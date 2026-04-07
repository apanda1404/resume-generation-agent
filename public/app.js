const form = document.getElementById("resume-form");
const statusBox = document.getElementById("status");
const generateBtn = document.getElementById("generateBtn");

function setStatus(message, type = "info") {
  statusBox.textContent = message;
  statusBox.dataset.type = type;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const formData = new FormData(form);
  generateBtn.disabled = true;
  setStatus("Generating your tailored resume. This can take a few moments...", "info");

  try {
    const response = await fetch("/api/generate-resume", {
      method: "POST",
      body: formData,
    });

    if (!response.ok) {
      let errorMessage = "Something went wrong while generating the resume.";
      try {
        const errorPayload = await response.json();
        errorMessage = errorPayload.error || errorMessage;
      } catch (error) {
        // Ignore JSON parsing failure and keep the default message.
      }
      throw new Error(errorMessage);
    }

    const disposition = response.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="(.+)"/i);
    const filename = match ? match[1] : "tailored-resume";
    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);

    setStatus("Your updated resume is ready and has started downloading.", "success");
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    generateBtn.disabled = false;
  }
});
