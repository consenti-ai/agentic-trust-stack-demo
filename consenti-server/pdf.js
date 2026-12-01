// Renders the agreement PDF and tracks where the signature/date fields land
// so we can tell Blocksee's REST API exactly where to place them (as
// percentages of page width/height, matching what create_agreement_from_text
// produces).

const PDFDocument = require('pdfkit');

const PAGE_SIZE = 'LETTER'; // 612 x 792 pt

function renderAgreementPdf({ title, recital, clauses, parties, termsRef }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: PAGE_SIZE, margins: { top: 72, bottom: 72, left: 72, right: 72 } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), fields }));
    doc.on('error', reject);

    const fields = [];
    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const pct = (x, y) => ({ x: (x / pageW) * 100, y: (y / pageH) * 100 });

    // pdfkit has no doc.page.number — track 1-indexed page count ourselves.
    // 'pageAdded' only fires for pages after the first (implicit) one.
    let pageIndex = 1;
    doc.on('pageAdded', () => { pageIndex++; });

    doc.font('Helvetica-Bold').fontSize(18).text(title, { align: 'center' });
    doc.moveDown(1.5);

    doc.font('Helvetica').fontSize(11).text(recital, { align: 'justify' });
    doc.moveDown(1);

    clauses.forEach((clause, i) => {
      doc.font('Helvetica-Bold').fontSize(11).text(`${i + 1}. ${clause.heading}. `, { continued: true });
      doc.font('Helvetica').fontSize(11).text(clause.text, { align: 'justify' });
      doc.moveDown(0.8);
    });

    // Join this signed rendering to the Consenti terms document it was
    // generated from, so the signed PDF and the acceptance record name the
    // same terms.
    if (termsRef) {
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').fontSize(9).text('Terms reference');
      doc.font('Helvetica').fontSize(9).text(
        `This document is a rendering of the terms published at ${termsRef.terms_url}. ` +
        `Consenti terms hash: ${termsRef.terms_hash}`
      );
    }

    doc.moveDown(1.5);

    parties.forEach((party, i) => {
      doc.font('Helvetica').fontSize(11).text(`${party.name}`);
      const sigLineY = doc.y;
      doc.text('Signature: ________________________        Date: ______________');
      const { x: sigX, y: sigY } = pct(72, sigLineY);
      const { x: dateX } = pct(72 + 260, sigLineY);
      fields.push({ type: 'signature', label: `${party.name} - Signature`, signer_index: i, x: sigX, y: sigY, page: pageIndex });
      fields.push({ type: 'date-signed', label: `${party.name} - Date`, signer_index: i, x: dateX, y: sigY, page: pageIndex });
      doc.moveDown(1.2);
    });

    doc.end();
  });
}

// A one-document, human-readable account of an acceptance: which terms, who
// accepted, under what authority, and the hashes that let a verifier check
// it. Blocksee stores this PDF with the seal so the acceptance can be opened
// and read from Sealed Documents. `sections` is a list of
// { heading, rows: [[label, value], ...] } followed by the terms themselves.
function renderReceiptPdf({ title, subtitle, sections, terms, footer }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: PAGE_SIZE, margins: { top: 64, bottom: 64, left: 64, right: 64 } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('Helvetica-Bold').fontSize(18).text(title);
    doc.moveDown(0.2);
    doc.font('Helvetica').fontSize(11).fillColor('#444444').text(subtitle);
    doc.fillColor('#000000').moveDown(1);

    sections.forEach((section) => {
      doc.font('Helvetica-Bold').fontSize(12).text(section.heading);
      doc.moveDown(0.3);
      section.rows.forEach(([label, value]) => {
        doc.font('Helvetica-Bold').fontSize(9).text(`${label}: `, { continued: true });
        doc.font('Helvetica').fontSize(9).text(String(value));
      });
      doc.moveDown(0.8);
    });

    doc.font('Helvetica-Bold').fontSize(12).text('The terms accepted');
    doc.moveDown(0.3);
    doc.font('Helvetica').fontSize(9).text(terms.recital, { align: 'justify' });
    doc.moveDown(0.5);
    terms.clauses.forEach((clause, i) => {
      doc.font('Helvetica-Bold').fontSize(9).text(`${i + 1}. ${clause.heading}. `, { continued: true });
      doc.font('Helvetica').fontSize(9).text(clause.text, { align: 'justify' });
      doc.moveDown(0.35);
    });

    doc.moveDown(0.8);
    doc.font('Helvetica-Oblique').fontSize(8).fillColor('#444444').text(footer, { align: 'left' });
    doc.end();
  });
}

module.exports = { renderAgreementPdf, renderReceiptPdf };
