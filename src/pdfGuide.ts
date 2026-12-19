type PdfControlInfo = {
  name: string | null;
  controlType: string | null;
  automationId: string | null;
  className: string | null;
  frameworkId: string | null;
  uiPath: string[];
};

export type PdfGuideStep = {
  id: string;
  title: string;
  path: string;
  control: PdfControlInfo | null;
  notes: string;
  screenshot: string;
};

export function controlDetails(control: PdfControlInfo | null) {
  if (!control) return [];
  return [
    control.name ? `Name: ${control.name}` : null,
    control.controlType ? `Type: ${control.controlType}` : null,
    control.automationId ? `Automation ID: ${control.automationId}` : null,
    control.className ? `Class: ${control.className}` : null,
    control.frameworkId ? `Framework: ${control.frameworkId}` : null,
    control.uiPath.length ? `UI path: ${control.uiPath.join(" › ")}` : null,
  ].filter((detail): detail is string => detail !== null);
}

export async function createGuidePdf(steps: readonly PdfGuideStep[]) {
  const { jsPDF } = await import("jspdf");
  const pdf = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
  });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const margin = 16;
  const contentWidth = pageWidth - margin * 2;
  const contentTop = 18;
  const contentBottom = pageHeight - 9;

  // Cover page: the whole first page is the Xtreme workflow guide cover.
  pdf.setFillColor(6, 17, 67);
  pdf.rect(0, 0, pageWidth, pageHeight, "F");

  pdf.setTextColor(210, 221, 210);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(9);
  pdf.text("XTREME  /  WORKFLOW DOCUMENTATION", margin, 30);

  pdf.setFont("times", "italic");
  pdf.setFontSize(34);
  pdf.text("Xtreme", margin, 116);

  pdf.setTextColor(243, 239, 230);
  pdf.setFont("times", "bold");
  pdf.setFontSize(44);
  const coverTitle = pdf.splitTextToSize("WORKFLOW GUIDE", contentWidth);
  pdf.text(coverTitle, margin, 140);

  pdf.setDrawColor(193, 91, 61);
  pdf.setLineWidth(1);
  pdf.line(margin, 152, margin + 36, 152);

  pdf.setTextColor(210, 221, 210);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(11);
  const coverSummary = pdf.splitTextToSize(
    `${steps.length} documented ${steps.length === 1 ? "step" : "steps"} · step-by-step screenshots, navigation and notes`,
    contentWidth,
  );
  pdf.text(coverSummary, margin, 166);

  pdf.setDrawColor(58, 78, 66);
  pdf.line(margin, pageHeight - 34, pageWidth - margin, pageHeight - 34);
  pdf.setTextColor(160, 176, 162);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(8);
  pdf.text(
    new Date().toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "long",
      year: "numeric",
    }),
    margin,
    pageHeight - 25,
  );


  const maxPageHeight = contentBottom - contentTop;
  let pageOpen = false;
  let y = contentTop;

  const startContentPage = () => {
    pdf.addPage();
    pdf.setFillColor(6, 17, 67);
    pdf.rect(0, 0, pageWidth, 9, "F");
    pdf.setTextColor(243, 239, 230);
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(7);
    pdf.text("Xtreme  /  HOW-TO", margin, 5.7);
    pageOpen = true;
    y = contentTop;
  };

  // Step blocks flow onto the current page and only break when the next
  // step would not fit, so short guides fill a single page.
  steps.forEach((step, index) => {
    const image = pdf.getImageProperties(step.screenshot);

    const titleLines = pdf.splitTextToSize(
      step.title || `Step ${index + 1}`,
      contentWidth,
    );
    const pathLines = pdf.splitTextToSize(
      step.path || "Navigation path not set",
      contentWidth,
    );
    const notes = step.notes.trim();
    const noteLines = notes ? pdf.splitTextToSize(notes, contentWidth) : [];

    const labelHeight = 4.5;
    const titleLineHeight = 5.5;
    const titleHeight = titleLines.length * titleLineHeight + 1;
    const bodyLineHeight = 3.3;
    const pathHeight = pathLines.length * bodyLineHeight + 1.5;
    const notesHeight = noteLines.length
      ? 3.5 + noteLines.length * bodyLineHeight + 1.5
      : 0;
    const afterImageHeight = 2.5;
    const dividerHeight = 3.5;

    const textHeight = labelHeight + titleHeight + pathHeight + notesHeight;
    const availableImageHeight =
      maxPageHeight - textHeight - afterImageHeight - dividerHeight;

    let imageWidth = contentWidth;
    let imageHeight = contentWidth * (image.height / image.width);
    if (imageHeight > availableImageHeight) {
      imageHeight = Math.max(10, availableImageHeight);
      imageWidth = imageHeight * (image.width / image.height);
    }

    const blockHeight =
      textHeight + imageHeight + afterImageHeight + dividerHeight;
    if (!pageOpen || y + blockHeight > contentBottom) {
      startContentPage();
    }

    pdf.setTextColor(23, 39, 32);
    pdf.setFont("times", "bold");
    pdf.setFontSize(14);
    pdf.text(titleLines, margin, y + 4.2);
    y += titleHeight;

    pdf.setTextColor(89, 104, 93);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(7.5);
    pdf.text(pathLines, margin, y + 2.6);
    y += pathHeight;

    if (noteLines.length) {
      pdf.setTextColor(23, 39, 32);
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(6.5);
      pdf.text("NOTES", margin, y + 2.2);
      y += 3.5;
      pdf.setTextColor(64, 82, 70);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(7.5);
      pdf.text(noteLines, margin, y + 2.6);
      y += noteLines.length * bodyLineHeight + 1.5;
    }

    pdf.addImage(
      step.screenshot,
      step.screenshot.startsWith("data:image/jpeg") ? "JPEG" : "PNG",
      margin + (contentWidth - imageWidth) / 2,
      y,
      imageWidth,
      imageHeight,
    );
    y += imageHeight + afterImageHeight;

    if (index < steps.length - 1) {
      pdf.setDrawColor(217, 218, 207);
      pdf.setLineWidth(0.2);
      pdf.line(margin, y, pageWidth - margin, y);
      y += dividerHeight;
    }
  });

  return pdf.output("blob");
}
