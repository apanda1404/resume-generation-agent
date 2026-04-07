const express = require("express");
const multer = require("multer");
const dotenv = require("dotenv");
const OpenAI = require("openai");
const mammoth = require("mammoth");
const pdfParse = require("pdf-parse");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} = require("docx");

dotenv.config();

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const port = process.env.PORT || 3000;

app.use(express.static("public"));

function requireApiKey() {
  if (!process.env.OPENAI_API_KEY) {
    const error = new Error("Missing OPENAI_API_KEY in environment variables.");
    error.statusCode = 500;
    throw error;
  }

  return new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
}

async function extractResumeText(file) {
  const name = file.originalname.toLowerCase();

  if (name.endsWith(".txt") || name.endsWith(".md")) {
    return file.buffer.toString("utf8");
  }

  if (name.endsWith(".docx")) {
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    return result.value;
  }

  if (name.endsWith(".pdf")) {
    const result = await pdfParse(file.buffer);
    return result.text;
  }

  throw new Error("Unsupported file type. Upload a .pdf, .docx, .txt, or .md resume.");
}

function safeFileName(input) {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function parseModelOutput(text) {
  const cleaned = text.replace(/^```json\s*/i, "").replace(/\s*```$/, "");

  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed.fullText || !Array.isArray(parsed.sections)) {
      throw new Error("Model response missing required fields.");
    }
    return parsed;
  } catch (error) {
    throw new Error("Failed to parse the generated resume. Please try again.");
  }
}

async function generateTailoredResume(resumeText, jobDetails) {
  const client = requireApiKey();
  const prompt = `
You are an expert resume writer.
Rewrite the candidate's resume so it is tailored to the target role while staying truthful.

Rules:
- Do not invent employers, dates, degrees, certifications, or measurable results.
- Improve wording, prioritization, ordering, and keyword alignment.
- Keep the result concise and professional.
- Preserve important accomplishments from the base resume.
- Return valid JSON only.

JSON schema:
{
  "candidateName": "string",
  "targetRole": "string",
  "summary": "string",
  "sections": [
    {
      "title": "string",
      "items": ["string"]
    }
  ],
  "fullText": "plain text resume with headings and bullet points"
}

Target job details:
${jobDetails}

Base resume:
${resumeText}
`;

  const response = await client.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: prompt }],
  });

  return parseModelOutput(response.choices[0].message.content);
}

async function buildDocx(resume) {
  const doc = new Document({
    sections: [
      {
        properties: {},
        children: [
          new Paragraph({
            heading: HeadingLevel.TITLE,
            children: [new TextRun({ text: resume.candidateName || "Updated Resume", bold: true })],
          }),
          ...(resume.targetRole
            ? [
                new Paragraph({
                  children: [new TextRun({ text: resume.targetRole, italics: true })],
                  spacing: { after: 240 },
                }),
              ]
            : []),
          ...(resume.summary
            ? [
                new Paragraph({
                  heading: HeadingLevel.HEADING_1,
                  text: "Professional Summary",
                }),
                new Paragraph({
                  text: resume.summary,
                  spacing: { after: 240 },
                }),
              ]
            : []),
          ...resume.sections.flatMap((section) => {
            const sectionParagraphs = [
              new Paragraph({
                heading: HeadingLevel.HEADING_1,
                text: section.title,
              }),
            ];

            for (const item of section.items) {
              sectionParagraphs.push(
                new Paragraph({
                  text: item,
                  bullet: { level: 0 },
                })
              );
            }

            sectionParagraphs.push(new Paragraph({ text: "" }));
            return sectionParagraphs;
          }),
        ],
      },
    ],
  });

  return Packer.toBuffer(doc);
}

async function buildPdf(resume) {
  const pdfDoc = await PDFDocument.create();
  let page = pdfDoc.addPage([612, 792]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const margin = 48;
  const fontSize = 11;
  const lineHeight = 16;
  const pageWidth = page.getWidth() - margin * 2;
  let y = 750;

  const wrapText = (text, activeFont, size) => {
    const words = text.split(/\s+/);
    const lines = [];
    let current = "";

    for (const word of words) {
      const next = current ? `${current} ${word}` : word;
      const width = activeFont.widthOfTextAtSize(next, size);
      if (width <= pageWidth) {
        current = next;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }

    if (current) lines.push(current);
    return lines;
  };

  const addLine = (text, activeFont = font, size = fontSize, color = rgb(0, 0, 0)) => {
    const lines = wrapText(text, activeFont, size);

    for (const line of lines) {
      if (y < 60) {
        page = pdfDoc.addPage([612, 792]);
        y = 750;
      }

      page.drawText(line, {
        x: margin,
        y,
        size,
        font: activeFont,
        color,
      });
      y -= lineHeight;
    }
  };

  addLine(resume.candidateName || "Updated Resume", boldFont, 20);
  y -= 6;

  if (resume.targetRole) {
    addLine(resume.targetRole, font, 12, rgb(0.25, 0.25, 0.25));
    y -= 8;
  }

  if (resume.summary) {
    addLine("Professional Summary", boldFont, 14);
    addLine(resume.summary);
    y -= 8;
  }

  for (const section of resume.sections) {
    addLine(section.title, boldFont, 14);
    for (const item of section.items) {
      addLine(`- ${item}`);
    }
    y -= 8;
  }

  return Buffer.from(await pdfDoc.save());
}

app.post("/api/generate-resume", upload.single("resumeFile"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "Upload a base resume file first." });
    }

    const { jobDetails, outputFormat = "docx" } = req.body;
    if (!jobDetails || !jobDetails.trim()) {
      return res.status(400).json({ error: "Add the job requirements or job details." });
    }

    const resumeText = await extractResumeText(req.file);
    const tailoredResume = await generateTailoredResume(resumeText, jobDetails.trim());

    const fileStem = safeFileName(
      `${tailoredResume.candidateName || "candidate"}-${tailoredResume.targetRole || "tailored-resume"}`
    );

    if (outputFormat === "pdf") {
      const pdfBuffer = await buildPdf(tailoredResume);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${fileStem}.pdf"`);
      return res.send(pdfBuffer);
    }

    const docxBuffer = await buildDocx(tailoredResume);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${fileStem}.docx"`);
    return res.send(docxBuffer);
  } catch (error) {
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      error: error.message || "Unable to generate the tailored resume.",
    });
  }
});

app.listen(port, () => {
  console.log(`Resume generation agent running on http://localhost:${port}`);
});
