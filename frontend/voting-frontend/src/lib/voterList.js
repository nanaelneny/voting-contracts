// Reads an eligible voter list from a CSV file (what Excel saves with "Save As → CSV").
//
// Accepted layouts:
//   - with a header row: a column called "Student ID" / "Member ID" / "ID" / "Index number",
//     and optionally "Email" and "Name" columns, in any order;
//   - without a header: the ID in the first column; an email and a name may follow.
// Commas, semicolons (Excel in some countries) and tabs all work as separators.

/** Same rule as the server: spaces are ignored and letters are compared in capitals. */
export const normaliseId = (s) => String(s ?? "").replace(/\s+/g, "").toUpperCase();

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Splits CSV text into rows of cells, handling "quoted, cells" and "" inside quotes. */
export function parseCsv(text) {
  const src = text.replace(/^﻿/, ""); // Excel adds an invisible marker at the start
  const firstLine = src.split(/\r?\n/, 1)[0] || "";
  const counts = { ",": 0, ";": 0, "\t": 0 };
  for (const ch of firstLine) if (ch in counts) counts[ch]++;
  const sep = Object.keys(counts).reduce((a, b) => (counts[b] > counts[a] ? b : a), ",");

  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c !== ""));
}

const isIdHeader = (h) => /^(student|member|staff|index|matric|reg(istration)?)?[\s._-]*(id|no\.?|number|num)$/i.test(h) || /^id$/i.test(h);
const isEmailHeader = (h) => /^e-?mail(\s*address)?$/i.test(h);
const isNameHeader = (h) => /^(full[\s_-]*)?name$/i.test(h);

/**
 * @returns {{ voters: {memberId, email, fullName}[], errors: string[], skipped: string[], hasHeader: boolean }}
 *   errors must be fixed before the list can be used; skipped rows are left out.
 */
export function readVoterList(text) {
  const rows = parseCsv(text);
  const errors = [];
  const skipped = [];
  if (rows.length === 0) return { voters: [], errors: ["The file is empty."], skipped, hasHeader: false };

  const header = rows[0];
  // A first row of words above rows of numbers is a header too, even with unfamiliar names.
  const wordsAboveNumbers = rows.length > 1 && !/\d/.test(header[0]) && /\d/.test(rows[1][0]);
  const hasHeader = header.some((h) => isIdHeader(h) || isEmailHeader(h)) || wordsAboveNumbers;
  let idCol = 0;
  let emailCol = -1;
  let nameCol = -1;
  if (hasHeader) {
    idCol = header.findIndex(isIdHeader);
    emailCol = header.findIndex(isEmailHeader);
    nameCol = header.findIndex(isNameHeader);
    if (idCol === -1) {
      return { voters: [], errors: [`No ID column found. Name one column "Student ID" (or "ID"). The columns are: ${header.join(", ")}.`], skipped, hasHeader };
    }
  } else {
    // No header: ID first; find the email and name columns from the first row.
    emailCol = rows[0].findIndex((c, i) => i !== 0 && c.includes("@"));
    nameCol = rows[0].findIndex((c, i) => i !== 0 && i !== emailCol && c !== "");
  }

  const seen = new Map();
  const voters = [];
  rows.slice(hasHeader ? 1 : 0).forEach((r, i) => {
    const line = i + (hasHeader ? 2 : 1); // the row number Excel shows
    const memberId = normaliseId(r[idCol]);
    if (!memberId) {
      skipped.push(`Row ${line} has no ID`);
      return;
    }
    if (memberId.length > 50) {
      errors.push(`Row ${line}: the ID is longer than 50 characters`);
      return;
    }
    if (seen.has(memberId)) {
      errors.push(`The ID ${memberId} is on rows ${seen.get(memberId)} and ${line}`);
      return;
    }
    seen.set(memberId, line);
    const email = emailCol >= 0 && r[emailCol] ? r[emailCol].toLowerCase() : null;
    if (email && !EMAIL.test(email)) errors.push(`Row ${line}: "${r[emailCol]}" isn't a valid email address`);
    const fullName = nameCol >= 0 && r[nameCol] ? r[nameCol].slice(0, 150) : null;
    voters.push({ memberId, email, fullName });
  });
  if (voters.length === 0 && errors.length === 0) errors.push("No voters found in the file.");
  return { voters, errors, skipped, hasHeader };
}

/** A small example file for officers to copy. */
export const SAMPLE_CSV = "Student ID,Email,Name\r\n20841234,ama.mensah@st.knust.edu.gh,Ama Mensah\r\n20845678,kwame.asante@st.knust.edu.gh,Kwame Asante\r\n";
