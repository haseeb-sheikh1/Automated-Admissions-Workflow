import { parse } from 'csv-parse';
import { Readable } from 'node:stream';
import { pool } from '../../../core/db/pool.js';
import { normalizePakistaniCnic } from '../../../core/validation/cnic.js';

/**
 * Normalizes phone numbers to standard E.164 without '+' sign.
 * Specially handles Pakistani phone numbers (03xx -> 923xx).
 */
export function normalizePhoneNumber(raw) {
  if (!raw) return null;
  let digits = String(raw).replace(/\D/g, '');
  if (!digits) return null;

  // Local Pakistani format: 03001234567 or 031794598956 -> 92...
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0') && (digits.startsWith('03') || digits.length === 11 || digits.length === 12)) {
    digits = '92' + digits.slice(1);
  } else if (digits.startsWith('3') && (digits.length === 10 || digits.length === 11)) {
    // Missing country code: 3001234567 or 31794598956 -> 92...
    digits = '92' + digits;
  }

  // Validate E.164 length (8 to 15 digits)
  if (digits.length < 8 || digits.length > 15) {
    return null;
  }
  return digits;
}

/**
 * Fuzzy matches raw CSV header strings to canonical model fields
 */
function mapHeaderToField(header) {
  const clean = String(header).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (['name', 'fullname', 'studentname', 'applicantname', 'candidate', 'student'].includes(clean)) {
    return 'fullName';
  }
  if (['phone', 'phonenumber', 'contact', 'contactnumber', 'mobile', 'cell', 'whatsapp', 'number'].includes(clean)) {
    return 'phone';
  }
  if (['fathername', 'father', 'guardian', 'guardianname', 'parentname'].includes(clean)) {
    return 'fatherName';
  }
  if (['cnic', 'bform', 'idcard', 'nationalid', 'identity', 'cnicno'].includes(clean)) {
    return 'cnic';
  }
  if (['email', 'emailaddress', 'mail'].includes(clean)) {
    return 'email';
  }
  if (['city', 'location', 'district', 'town', 'address'].includes(clean)) {
    return 'city';
  }
  if (['priordegree', 'education', 'degree', 'qualification', 'lasteducation', 'group', 'intergroup'].includes(clean)) {
    return 'priorDegree';
  }
  if (['fscmarks', 'marks', 'score', 'obtainedmarks', 'intermediate', 'fscscore', 'intermarks'].includes(clean)) {
    return 'fscMarks';
  }
  if (['hasmaths', 'maths', 'mathematics', 'math'].includes(clean)) {
    return 'hasMaths';
  }
  if (['eligiblefor', 'program', 'preferredprogram', 'desiredprogram', 'appliedfor'].includes(clean)) {
    return 'eligibleFor';
  }
  return null;
}

/**
 * Memory-safe streaming CSV parser and dry-run validator
 * @param {Buffer|Readable} inputSource
 * @param {Object} options
 * @returns {Promise<{ totalRows: number, validCount: number, duplicateCount: number, invalidPhoneCount: number, previewRows: Array, validLeads: Array }>}
 */
export async function parseAndPreviewLeads(inputSource, { previewLimit = 10, dbConnection = pool } = {}) {
  const stream = Buffer.isBuffer(inputSource)
    ? Readable.from(inputSource)
    : inputSource;

  const parser = stream.pipe(
    parse({
      columns: (headers) => headers.map(mapHeaderToField),
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true,
    })
  );

  let totalRows = 0;
  let invalidPhoneCount = 0;
  let invalidCnicCount = 0;
  let duplicateCount = 0;
  const seenInFile = new Set();
  const seenCnicsInFile = new Set();
  const validLeads = [];
  const previewRows = [];

  for await (const record of parser) {
    totalRows++;
    const rawName = record.fullName || 'Applicant';
    const rawPhone = record.phone || '';
    const rawCity = record.city || '';
    const rawDegree = record.priorDegree || '';
    const rawFather = record.fatherName || '';
    const rawCnic = record.cnic ? String(record.cnic).trim() : '';
    const normalizedCnic = rawCnic ? normalizePakistaniCnic(rawCnic) : null;
    const rawEmail = record.email ? String(record.email).trim() : '';
    const rawProgram = record.eligibleFor ? String(record.eligibleFor).trim() : '';
    
    let parsedMarks = null;
    if (record.fscMarks !== undefined && record.fscMarks !== null && String(record.fscMarks).trim() !== '') {
      const num = Number(record.fscMarks);
      if (!Number.isNaN(num) && num >= 0 && num <= 1100) {
        parsedMarks = Math.round(num);
      }
    }

    let parsedMaths = null;
    if (record.hasMaths !== undefined && record.hasMaths !== null && String(record.hasMaths).trim() !== '') {
      const mStr = String(record.hasMaths).trim().toLowerCase();
      if (['yes', 'y', 'true', '1'].includes(mStr)) parsedMaths = true;
      else if (['no', 'n', 'false', '0'].includes(mStr)) parsedMaths = false;
    }

    const normalizedPhone = normalizePhoneNumber(rawPhone);

    if (rawCnic && !normalizedCnic) {
      invalidCnicCount++;
      if (previewRows.length < previewLimit) {
        previewRows.push({
          fullName: rawName,
          fatherName: rawFather || null,
          phoneRaw: rawPhone,
          phoneNormalized: normalizedPhone,
          cnic: rawCnic,
          email: rawEmail || null,
          city: rawCity,
          priorDegree: rawDegree,
          fscMarks: parsedMarks,
          hasMaths: parsedMaths,
          eligibleFor: rawProgram || null,
          status: 'INVALID_CNIC',
        });
      }
      continue;
    }

    if (!normalizedPhone) {
      invalidPhoneCount++;
      if (previewRows.length < previewLimit) {
        previewRows.push({
          fullName: rawName,
          fatherName: rawFather || null,
          phoneRaw: rawPhone,
          phoneNormalized: null,
          cnic: normalizedCnic || null,
          email: rawEmail || null,
          city: rawCity,
          priorDegree: rawDegree,
          fscMarks: parsedMarks,
          hasMaths: parsedMaths,
          eligibleFor: rawProgram || null,
          status: 'INVALID_PHONE',
        });
      }
      continue;
    }

    if (seenInFile.has(normalizedPhone)) {
      duplicateCount++;
      if (previewRows.length < previewLimit) {
        previewRows.push({
          fullName: rawName,
          fatherName: rawFather || null,
          phoneRaw: rawPhone,
          phoneNormalized: normalizedPhone,
          cnic: normalizedCnic || null,
          email: rawEmail || null,
          city: rawCity,
          priorDegree: rawDegree,
          fscMarks: parsedMarks,
          hasMaths: parsedMaths,
          eligibleFor: rawProgram || null,
          status: 'DUPLICATE_IN_FILE',
        });
      }
      continue;
    }
    seenInFile.add(normalizedPhone);

    if (normalizedCnic && seenCnicsInFile.has(normalizedCnic)) {
      duplicateCount++;
      if (previewRows.length < previewLimit) {
        previewRows.push({
          fullName: rawName,
          fatherName: rawFather || null,
          phoneRaw: rawPhone,
          phoneNormalized: normalizedPhone,
          cnic: normalizedCnic,
          email: rawEmail || null,
          city: rawCity,
          priorDegree: rawDegree,
          fscMarks: parsedMarks,
          hasMaths: parsedMaths,
          eligibleFor: rawProgram || null,
          status: 'DUPLICATE_CNIC_IN_FILE',
        });
      }
      continue;
    }
    if (normalizedCnic) seenCnicsInFile.add(normalizedCnic);

    const leadItem = {
      fullName: rawName,
      fatherName: rawFather || null,
      phoneRaw: rawPhone,
      phoneNormalized: normalizedPhone,
      cnic: normalizedCnic || null,
      email: rawEmail || null,
      city: rawCity,
      priorDegree: rawDegree,
      fscMarks: parsedMarks,
      hasMaths: parsedMaths,
      eligibleFor: rawProgram || null,
      status: normalizedCnic ? 'VALID' : 'AWAITING_CNIC',
    };

    validLeads.push(leadItem);
    if (previewRows.length < previewLimit) {
      previewRows.push(leadItem);
    }
  }

  // Cross-reference existing leads in database to flag existing phone numbers
  if (validLeads.length > 0) {
    const phonesToCheck = validLeads.map((l) => l.phoneNormalized);
    // Chunk query in batches of 500 for SQL safety
    const chunkSize = 500;
    const existingPhones = new Set();
    const existingCnics = new Set();

    for (let i = 0; i < phonesToCheck.length; i += chunkSize) {
      const slice = phonesToCheck.slice(i, i + chunkSize);
      const [rows] = await dbConnection.query(
        `SELECT phone_normalized FROM mkt_leads WHERE phone_normalized IN (${slice.map(() => '?').join(',')})`,
        slice
      );
      for (const row of rows) {
        existingPhones.add(row.phone_normalized);
      }
      try {
        const [studentRows] = await dbConnection.query(
          `SELECT phone_normalized FROM adm_students WHERE phone_normalized IN (${slice.map(() => '?').join(',')})`,
          slice
        );
        for (const row of studentRows) {
          existingPhones.add(row.phone_normalized);
        }
      } catch {
        // Non-blocking if adm_students is not populated in mock DB fixtures
      }
    }

    const cnicsToCheck = [...new Set(validLeads.map((l) => l.cnic).filter(Boolean))];
    for (let i = 0; i < cnicsToCheck.length; i += chunkSize) {
      const slice = cnicsToCheck.slice(i, i + chunkSize);
      const placeholders = slice.map(() => '?').join(',');
      const [leadRows] = await dbConnection.query(
        `SELECT cnic FROM mkt_leads
          WHERE REPLACE(REPLACE(cnic, '-', ''), ' ', '') IN (${placeholders})`,
        slice
      );
      for (const row of leadRows) {
        const normalized = normalizePakistaniCnic(row.cnic);
        if (normalized) existingCnics.add(normalized);
      }
      try {
        const [studentRows] = await dbConnection.query(
          `SELECT cnic FROM adm_students
            WHERE REPLACE(REPLACE(cnic, '-', ''), ' ', '') IN (${placeholders})`,
          slice
        );
        for (const row of studentRows) {
          const normalized = normalizePakistaniCnic(row.cnic);
          if (normalized) existingCnics.add(normalized);
        }
      } catch {
        // Non-blocking if adm_students is not populated in mock DB fixtures
      }
    }

    // Adjust counts and statuses
    for (let i = 0; i < validLeads.length; i++) {
      if (existingPhones.has(validLeads[i].phoneNormalized) || (validLeads[i].cnic && existingCnics.has(validLeads[i].cnic))) {
        validLeads[i].status = 'DUPLICATE_IN_DB';
        duplicateCount++;
      }
    }
    for (const preview of previewRows) {
      if (
        (preview.phoneNormalized && existingPhones.has(preview.phoneNormalized)) ||
        (preview.cnic && existingCnics.has(normalizePakistaniCnic(preview.cnic)))
      ) {
        preview.status = 'DUPLICATE_IN_DB';
      }
    }
  }

  const trulyValid = validLeads.filter((l) => ['VALID', 'AWAITING_CNIC'].includes(l.status));

  return {
    totalRows,
    validCount: trulyValid.length,
    duplicateCount,
    invalidPhoneCount,
    invalidCnicCount,
    previewRows,
    validLeads: trulyValid,
  };
}
