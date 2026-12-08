import { pool } from '../../../core/db/pool.js';
import { IntakeTokenService } from './intake-token.service.js';
import { dispatchJob } from '../../../core/queue/outboxBus.js';
import { EVENT_TYPES } from '../../../contracts/event-types.js';
import {
  DOCUMENT_TYPES,
  DOCUMENT_VERIFICATION_STATUS,
  MANDATORY_ADMISSION_DOCUMENTS,
  STUDENT_OVERALL_STATUS,
  TOKEN_CONFIG,
} from '../verification.constants.js';
import { config } from '../../../core/config/env.js';
import { IdentityMatcherService } from './identity-matcher.service.js';
import { maskPakistaniCnic, normalizePakistaniCnic } from '../../../core/validation/cnic.js';
import {
  buildPortalUrl,
  formatDiscrepancyMessage,
} from './portal-message.service.js';

/**
 * Format proper title-cased legal name for ALL CAPS or all-lower strings
 * @param {string} name
 * @returns {string|null}
 */
export function formatProperName(name) {
  if (!name || typeof name !== 'string') return null;
  const clean = name.trim().replace(/\s+/g, ' ');
  if (clean.length < 2) return null;
  if (clean === clean.toUpperCase() || clean === clean.toLowerCase()) {
    return clean
      .toLowerCase()
      .split(' ')
      .map((w) => {
        if (!w) return '';
        return w
          .split('-')
          .map((sub) => (sub ? sub.charAt(0).toUpperCase() + sub.slice(1) : ''))
          .join('-');
      })
      .join(' ');
  }
  return clean;
}

/**
 * Resolves the official legal full name and father's full name from verified documents.
 * Priority: CNIC_FRONT > FSC_MARKSHEET > MATRIC_MARKSHEET > DOMICILE / gazette.
 * A verified CNIC is the legal-name authority; document length is only a tie-breaker.
 *
 * @param {Object} params
 * @param {Array} [params.verifiedDocs=[]]
 * @param {Object} [params.currentExtracted=null]
 * @param {Object} [params.currentPortal=null]
 * @returns {{ fullName: string|null, fatherName: string|null }}
 */
export function resolveBestVerifiedNames({ verifiedDocs = [], currentExtracted = null, currentPortal = null } = {}) {
  const candidateNames = [];
  const fatherNames = [];

  const addCandidate = (name, priority) => {
    if (!name || typeof name !== 'string') return;
    const clean = name.trim().replace(/\s+/g, ' ');
    if (clean.length >= 2) {
      candidateNames.push({ name: clean, priority, len: clean.length });
    }
  };

  const addFather = (name, priority) => {
    if (!name || typeof name !== 'string') return;
    const clean = name.trim().replace(/\s+/g, ' ');
    if (clean.length >= 2) {
      fatherNames.push({ name: clean, priority, len: clean.length });
    }
  };

  const getDocPriority = (docType) => {
    switch (docType) {
      case DOCUMENT_TYPES.CNIC_FRONT:
      case 'CNIC_FRONT':
        return 1;
      case DOCUMENT_TYPES.FSC_MARKSHEET:
      case 'FSC_MARKSHEET':
        return 2;
      case DOCUMENT_TYPES.MATRIC_MARKSHEET:
      case 'MATRIC_MARKSHEET':
        return 3;
      case DOCUMENT_TYPES.DOMICILE:
      case 'DOMICILE':
        return 4;
      default:
        return 5;
    }
  };

  if (Array.isArray(verifiedDocs)) {
    for (const doc of verifiedDocs) {
      const priority = getDocPriority(doc.doc_type);
      let ext = doc.extracted_data;
      if (typeof ext === 'string') {
        try { ext = JSON.parse(ext); } catch { ext = null; }
      }
      if (ext && typeof ext === 'object') {
        addCandidate(ext.candidateName || ext.name || ext.full_name, priority);
        addFather(ext.fatherName || ext.father_name, priority);
      }
      let pv = doc.portal_verification_data;
      if (typeof pv === 'string') {
        try { pv = JSON.parse(pv); } catch { pv = null; }
      }
      if (pv && typeof pv === 'object') {
        addCandidate(pv.candidateName || pv.studentName || pv.name, priority);
        addFather(pv.fatherName || pv.father_name, priority);
      }
    }
  }

  if (currentExtracted && typeof currentExtracted === 'object') {
    addCandidate(currentExtracted.candidateName || currentExtracted.name || currentExtracted.full_name, 2);
    addFather(currentExtracted.fatherName || currentExtracted.father_name, 2);
  }
  if (currentPortal && typeof currentPortal === 'object') {
    addCandidate(currentPortal.candidateName || currentPortal.studentName || currentPortal.name, 2);
    addFather(currentPortal.fatherName || currentPortal.father_name, 2);
  }

  candidateNames.sort((a, b) => a.priority - b.priority || b.len - a.len);

  fatherNames.sort((a, b) => a.priority - b.priority || b.len - a.len);

  const bestFullName = candidateNames[0]?.name ? formatProperName(candidateNames[0].name) : null;
  const bestFatherName = fatherNames[0]?.name ? formatProperName(fatherNames[0].name) : null;

  return { fullName: bestFullName, fatherName: bestFatherName };
}

export class VerificationDecisionService {
  /**
   * Evaluate verification outcome for a document against student declared records
   *
   * @param {Object} params
   * @param {number} params.documentId
   * @param {number} params.studentId
   * @param {string} params.docType
   * @param {Object} params.extractedOcr
   * @param {Object} [params.portalVerification]
   * @param {any} [params.connection=pool]
   */
  static async evaluateDocumentVerification({
    documentId,
    studentId,
    docType,
    extractedOcr,
    portalVerification,
    connection = pool,
  }) {
    // 1. Fetch student data, marketing lead records, and token attempt count
    const [students] = await connection.execute(
      `SELECT s.id, s.cnic, s.full_name, s.father_name, s.city, s.phone_normalized,
              s.fsc_obtained_marks, s.matric_obtained_marks,
              s.overall_status, s.discrepancy_notes, s.lead_id,
              l.cnic AS lead_cnic, l.full_name AS lead_name, l.city AS lead_city,
              d.token_id, t.attempt_count
         FROM adm_students s
         JOIN adm_student_documents d ON d.id = ? AND d.student_id = s.id
    LEFT JOIN mkt_leads l ON l.id = s.lead_id
    LEFT JOIN adm_intake_tokens t ON t.id = d.token_id
        WHERE s.id = ?`,
      [documentId, studentId]
    );

    if (!students.length) {
      throw new Error(`Student ${studentId} or document ${documentId} not found.`);
    }

    const student = students[0];
    const attemptCount = student.attempt_count || 1;

    // =========================================================================
    // BRANCH A: CNIC FRONT / CNIC BACK IDENTITY VERIFICATION
    // =========================================================================
    if (docType === DOCUMENT_TYPES.CNIC_FRONT) {
      if (extractedOcr?.isMock || extractedOcr?.source === 'MOCK') {
        if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV === 'production') {
          return this._handleManualReviewEscalation({
            documentId,
            student,
            discrepancyReason: 'Simulated OCR data cannot be used for a candidate decision.',
            connection,
          });
        }
      }

      const declaredCnicRaw = student.lead_cnic || student.cnic || '';
      const declaredCnicDigits = normalizePakistaniCnic(declaredCnicRaw);
      const extractedCnicDigits = normalizePakistaniCnic(extractedOcr?.cnic);
      const cnicName = String(extractedOcr?.candidateName || '').trim();

      if (!declaredCnicDigits) {
        return await this._handleManualReviewEscalation({
          documentId,
          student,
          discrepancyReason: 'The declared marketing CNIC is missing or invalid. Correct the lead record before verifying this card.',
          connection,
        });
      }

      if (!extractedCnicDigits) {
        return this._handleAttemptDiscrepancy({
          documentId,
          student,
          docType,
          attemptCount,
          discrepancyReason: 'The uploaded CNIC number could not be read as exactly 13 digits. Please upload a clear image of the correct card.',
          connection,
        });
      }

      if (declaredCnicDigits !== extractedCnicDigits) {
        const reason = `The CNIC number does not match the registration record (record: ${maskPakistaniCnic(declaredCnicDigits)}, uploaded card: ${maskPakistaniCnic(extractedCnicDigits)}). Please upload the card for the CNIC recorded during registration.`;
        return this._handleAttemptDiscrepancy({
          documentId,
          student,
          docType,
          attemptCount,
          discrepancyReason: reason,
          connection,
        });
      }

      if (!cnicName || cnicName.length < 2) {
        return this._handleAttemptDiscrepancy({
          documentId,
          student,
          docType,
          attemptCount,
          discrepancyReason: 'The CNIC number matches, but the cardholder name could not be read. Please upload a clear image of the card front.',
          connection,
        });
      }

      // The exact number match establishes this card as the identity anchor.
      // Its extracted name becomes the canonical admissions name.
      return await this._handleVerifiedMatch({
        documentId,
        student,
        docType,
        extractedOcr,
        connection,
      });
    }

    // Every other identity-bearing document waits for the verified CNIC anchor.
    const [verifiedCnicRows] = await connection.execute(
      `SELECT id, extracted_data FROM adm_student_documents
        WHERE student_id = ? AND doc_type = ? AND verification_status IN (?, ?)
        ORDER BY id DESC LIMIT 1`,
      [studentId, DOCUMENT_TYPES.CNIC_FRONT, DOCUMENT_VERIFICATION_STATUS.MATCHED, DOCUMENT_VERIFICATION_STATUS.PORTAL_VERIFIED]
    );
    if (!verifiedCnicRows.length) {
      await connection.execute(
        `UPDATE adm_student_documents SET verification_status = ? WHERE id = ? AND student_id = ?`,
        [DOCUMENT_VERIFICATION_STATUS.PENDING, documentId, studentId]
      );
      await connection.execute(
        `UPDATE adm_students SET overall_status = ?, verified_at = NULL, verified_by = NULL WHERE id = ?`,
        [STUDENT_OVERALL_STATUS.UNDER_REVIEW, studentId]
      );
      return { status: 'AWAITING_VERIFIED_CNIC', overallStatus: STUDENT_OVERALL_STATUS.UNDER_REVIEW };
    }

    if (docType === DOCUMENT_TYPES.CNIC_BACK) {
      const backCnic = normalizePakistaniCnic(extractedOcr?.cnic);
      const verifiedCnic = normalizePakistaniCnic(student.cnic);
      if (!backCnic || !verifiedCnic || backCnic !== verifiedCnic) {
        return this._handleAttemptDiscrepancy({
          documentId,
          student,
          docType,
          attemptCount,
          discrepancyReason: `The CNIC back number does not match the verified CNIC (verified: ${maskPakistaniCnic(verifiedCnic)}, uploaded back: ${maskPakistaniCnic(backCnic)}). Please upload the matching card back.`,
          connection,
        });
      }
      return this._handleVerifiedMatch({ documentId, student, docType, extractedOcr, connection });
    }

    // =========================================================================
    // BRANCH B: DOMICILE CERTIFICATE RESIDENCE & NAME VERIFICATION
    // =========================================================================
    if (docType === DOCUMENT_TYPES.DOMICILE) {
      if (extractedOcr?.isMock || extractedOcr?.source === 'MOCK') {
        if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV === 'production') {
          return this._handleManualReviewEscalation({
            documentId,
            student,
            discrepancyReason: 'Simulated OCR data cannot be used for a candidate decision.',
            connection,
          });
        }
      }

      const domicileName = String(extractedOcr?.candidateName || '').trim();
      const extractedCity = String(extractedOcr?.city || extractedOcr?.district || extractedOcr?.tehsil || '').trim();

      if (!domicileName) {
        return this._handleAttemptDiscrepancy({
          documentId,
          student,
          docType,
          attemptCount,
          discrepancyReason: 'Could not read the candidate name from the domicile document. Please upload a clear image.',
          connection,
        });
      }

      const domicileNameMatch = IdentityMatcherService.compareIdentityNames(domicileName, student.full_name);
      if (domicileNameMatch.outcome === 'REVIEW') {
        return this._handleManualReviewEscalation({
          documentId,
          student,
          discrepancyReason: `The domicile name (${domicileName}) is not a clear automatic match to the verified CNIC name (${student.full_name}). Staff review is required.`,
          connection,
        });
      }
      if (domicileNameMatch.outcome === 'MISMATCH') {
        return this._handleAttemptDiscrepancy({
          documentId,
          student,
          docType,
          attemptCount,
          discrepancyReason: `The name on the domicile document (${domicileName}) conflicts with the verified CNIC name (${student.full_name}). Please upload the correct domicile document.`,
          connection,
        });
      }

      if (extractedOcr?.fatherName && student.father_name) {
        const fatherMatch = IdentityMatcherService.compareIdentityNames(extractedOcr.fatherName, student.father_name);
        if (fatherMatch.outcome === 'REVIEW') {
          return this._handleManualReviewEscalation({
            documentId,
            student,
            discrepancyReason: `The domicile father/guardian name (${extractedOcr.fatherName}) needs staff comparison with the verified record (${student.father_name}).`,
            connection,
          });
        }
        if (fatherMatch.outcome === 'MISMATCH') {
          return this._handleAttemptDiscrepancy({
            documentId,
            student,
            docType,
            attemptCount,
            discrepancyReason: `The father/guardian name on the domicile document (${extractedOcr.fatherName}) conflicts with the verified record (${student.father_name}). Please upload the correct document.`,
            connection,
          });
        }
      }

      // 2. Name matches! Add extracted city to DB for that student
      if (extractedCity) {
        try {
          await connection.execute(
            `UPDATE adm_students SET city = ? WHERE id = ?`,
            [extractedCity, student.id]
          );
          if (student.lead_id) {
            await connection.execute(
              `UPDATE mkt_leads SET city = ? WHERE id = ?`,
              [extractedCity, student.lead_id]
            );
          }
        } catch {
          // non-fatal if mock connection in unit tests
        }
      }

      // Officially verify Domicile!
      return await this._handleVerifiedMatch({
        documentId,
        student,
        docType,
        extractedOcr,
        connection,
      });
    }

    // Missing or inconclusive official sources are an admissions-side blocker,
    // not an applicant upload error. Keep the document in staff review and do
    // not send a replacement-link request until the needed gazette is available.
    if (['NO_SOURCE_CONFIGURED', 'NO_OFFICIAL_RESULT_MATCH', 'GAZETTE_ROLL_NOT_FOUND'].includes(portalVerification?.status)) {
      return this._handleManualReviewEscalation({
        documentId,
        student,
        discrepancyReason: portalVerification.reason || 'The matching official board gazette is not available. Staff must upload the gazette to continue verification.',
        connection,
      });
    }

    // =========================================================================
    // BRANCH C: ACADEMIC MARKSHEET (FSC / MATRIC) VERIFICATION
    // =========================================================================
    const ocrMarks = extractedOcr?.obtainedMarks;
    const isPass = typeof portalVerification?.isPass === 'boolean'
      ? portalVerification.isPass
      : extractedOcr?.isPass;

    let targetClaimedMarks = 0;
    if (docType === 'FSC_MARKSHEET') {
      targetClaimedMarks = student.fsc_obtained_marks || 0;
    } else if (docType === 'MATRIC_MARKSHEET') {
      targetClaimedMarks = student.matric_obtained_marks || 0;
    }

    const boardMarks = portalVerification?.boardMarks === null || portalVerification?.boardMarks === undefined
      ? Number.NaN
      : Number(portalVerification.boardMarks);
    const hasValidBoardMarks = Number.isFinite(boardMarks);

    // Ground Truth Hierarchy:
    // If official board portal or gazette result confirms the claimed marks,
    // auto-reconcile minor OCR reading artifacts (within 5 marks) with the authoritative board score
    const boardMatchesClaimed = hasValidBoardMarks && Boolean(targetClaimedMarks) && boardMarks === targetClaimedMarks;
    const boardMatchesOcr = hasValidBoardMarks && boardMarks === ocrMarks;
    const effectiveMarks = (boardMatchesClaimed && Number.isFinite(ocrMarks) && Math.abs(ocrMarks - boardMarks) <= 5)
      ? boardMarks
      : ocrMarks;

    if (effectiveMarks !== ocrMarks && Number.isFinite(effectiveMarks)) {
      extractedOcr.obtainedMarks = effectiveMarks;
    }

    const marksMatch = Number.isFinite(effectiveMarks) && Number.isFinite(extractedOcr?.totalMarks) && extractedOcr.totalMarks > 0 && effectiveMarks >= 0 && effectiveMarks <= extractedOcr.totalMarks &&
      (!targetClaimedMarks || targetClaimedMarks === effectiveMarks);
    const identityChecks = [];
    if (extractedOcr?.candidateName) {
      identityChecks.push({
        field: 'candidate name',
        uploaded: extractedOcr.candidateName,
        reference: student.full_name,
        comparison: IdentityMatcherService.compareIdentityNames(extractedOcr.candidateName, student.full_name),
      });
      if (portalVerification?.candidateName) {
        identityChecks.push({
          field: 'official result name',
          uploaded: portalVerification.candidateName,
          reference: student.full_name,
          comparison: IdentityMatcherService.compareIdentityNames(portalVerification.candidateName, student.full_name),
        });
      }
    }
    if (extractedOcr?.fatherName && student.father_name) {
      identityChecks.push({
        field: "father's name",
        uploaded: extractedOcr.fatherName,
        reference: student.father_name,
        comparison: IdentityMatcherService.compareIdentityNames(extractedOcr.fatherName, student.father_name),
      });
    }
    const marksheetCnic = normalizePakistaniCnic(extractedOcr?.cnic);
    const verifiedCnic = normalizePakistaniCnic(student.cnic);
    const marksheetCnicConflict = Boolean(marksheetCnic && verifiedCnic && marksheetCnic !== verifiedCnic);
    const identityMismatch = identityChecks.find((check) => check.comparison.outcome === 'MISMATCH');
    const identityNeedsReview = identityChecks.find((check) => check.comparison.outcome === 'REVIEW');
    const identityMatched = identityChecks.length > 0 && identityChecks.every((check) => check.comparison.outcome === 'MATCH');
    const boardTotal = portalVerification?.totalMarks === null || portalVerification?.totalMarks === undefined
      ? null
      : Number(portalVerification.totalMarks);
    const totalMarksCompatible = boardTotal === null || !Number.isFinite(boardTotal)
      || boardTotal === Number(extractedOcr?.totalMarks);
    const portalMatched = portalVerification?.isVerified === true && !portalVerification.isMock &&
      (boardMatchesOcr || (boardMatchesClaimed && Math.abs(ocrMarks - boardMarks) <= 5)) && identityMatched && totalMarksCompatible;

    if (extractedOcr?.isMock || extractedOcr?.source === 'MOCK') {
      return this._handleManualReviewEscalation({ documentId, student, discrepancyReason: 'Simulated OCR data cannot be used for a candidate decision.', connection });
    }

    if (!extractedOcr?.candidateName || !Number.isFinite(ocrMarks) || !Number.isFinite(extractedOcr?.totalMarks) || isPass === null) {
      return this._handleAttemptDiscrepancy({
        documentId,
        student,
        docType,
        attemptCount,
        discrepancyReason: 'The uploaded marksheet does not have readable name, marks, total marks, or pass status. Please upload a clearer image.',
        connection,
      });
    }
    if (!portalVerification || !Number.isFinite(Number(portalVerification.boardMarks))) {
      const explicitReason = portalVerification?.reason || 'No official board result is available for this marksheet.';
      return this._handleManualReviewEscalation({ documentId, student, discrepancyReason: explicitReason, connection });
    }

    if (marksheetCnicConflict) {
      return this._handleAttemptDiscrepancy({
        documentId,
        student,
        docType,
        attemptCount,
        discrepancyReason: `The CNIC printed on this marksheet (${maskPakistaniCnic(marksheetCnic)}) conflicts with the verified CNIC (${maskPakistaniCnic(verifiedCnic)}). Please upload the correct marksheet.`,
        connection,
      });
    }
    if (identityMismatch) {
      return this._handleAttemptDiscrepancy({
        documentId,
        student,
        docType,
        attemptCount,
        discrepancyReason: `The ${identityMismatch.field} on this document (${identityMismatch.uploaded}) conflicts with the verified CNIC record (${identityMismatch.reference}). Please upload the correct ${docType.replace(/_/g, ' ').toLowerCase()} document.`,
        connection,
      });
    }
    if (identityNeedsReview) {
      return this._handleManualReviewEscalation({
        documentId,
        student,
        discrepancyReason: `The ${identityNeedsReview.field} needs staff review against the verified CNIC record (${identityNeedsReview.reference}).`,
        connection,
      });
    }

    // Check Condition A: Verified Match
    if (marksMatch && portalMatched && isPass) {
      return await this._handleVerifiedMatch({
        documentId,
        student,
        docType,
        extractedOcr,
        portalVerification,
        connection,
      });
    }

    // Check Condition B or C: Discrepancy
    const discrepancyReason = portalVerification?.reason
      || (isPass === false
        ? (typeof portalVerification?.isPass === 'boolean'
          ? 'Official board result marks this candidate as not passed.'
          : 'Uploaded marksheet indicates that the candidate did not pass.')
        : !portalMatched
          ? `Official board result does not confirm the ${ocrMarks} marks shown on the uploaded marksheet.`
          : `Marksheet shows ${ocrMarks} marks, but applicant declared ${targetClaimedMarks} marks.`);

    // If candidate roll was not found in the official gazette or board source is missing,
    // escalate immediately to manual staff review with the explicit gazette reason.
    if (portalVerification?.status === 'GAZETTE_ROLL_NOT_FOUND' || portalVerification?.status === 'NO_SOURCE_CONFIGURED') {
      return await this._handleManualReviewEscalation({
        documentId,
        student,
        discrepancyReason,
        connection,
      });
    }

    if (attemptCount < TOKEN_CONFIG.MAX_ATTEMPTS) {
      // Condition B: Attempt 1 or 2 -> issue new token and send automated alert
      return await this._handleAttemptDiscrepancy({
        documentId,
        student,
        docType,
        attemptCount,
        discrepancyReason,
        connection,
      });
    }

    // Condition C: Attempt 3+ -> escalate to manual review
    return await this._handleManualReviewEscalation({
      documentId,
      student,
      discrepancyReason,
      connection,
    });
  }

  /**
   * Condition A: Verified Match
   */
  static async _handleVerifiedMatch({ documentId, student, docType, extractedOcr, portalVerification = null, connection }) {
    // Update document record
    await connection.execute(
      `UPDATE adm_student_documents
          SET verification_status = ?,
              verified_at = CURRENT_TIMESTAMP(3),
              reviewed_at = CURRENT_TIMESTAMP(3),
              reviewed_by = NULL,
              review_method = 'AUTOMATED',
              review_notes = NULL
        WHERE id = ? AND student_id = ?`,
      [DOCUMENT_VERIFICATION_STATUS.MATCHED, documentId, student.id]
    );

    if (docType === DOCUMENT_TYPES.CNIC_FRONT) {
      const verifiedCnic = normalizePakistaniCnic(extractedOcr?.cnic);
      if (!verifiedCnic) throw new Error('A CNIC document cannot be marked matched without exactly 13 readable digits.');
      await connection.execute(
        `UPDATE adm_students SET cnic = ? WHERE id = ?`,
        [verifiedCnic, student.id]
      );
    }

    // If marksheet, backfill verified marks into adm_students
    if (docType === 'FSC_MARKSHEET' && extractedOcr.obtainedMarks) {
      await connection.execute(
        `UPDATE adm_students
            SET fsc_obtained_marks = ?, fsc_total_marks = ?, fsc_roll_no = COALESCE(?, fsc_roll_no)
          WHERE id = ?`,
        [extractedOcr.obtainedMarks, extractedOcr.totalMarks || 1100, extractedOcr.rollNumber || null, student.id]
      );
    } else if (docType === 'MATRIC_MARKSHEET' && extractedOcr.obtainedMarks) {
      await connection.execute(
        `UPDATE adm_students
            SET matric_obtained_marks = ?, matric_total_marks = ?
          WHERE id = ?`,
        [extractedOcr.obtainedMarks, extractedOcr.totalMarks || 1100, student.id]
      );
    }

    // Check if ALL pending documents for this student are now MATCHED
    const [unmatched] = await connection.execute(
      `SELECT id FROM adm_student_documents
        WHERE student_id = ?
          AND doc_type <> ?
          AND verification_status NOT IN (?, ?)`,
      [student.id, DOCUMENT_TYPES.DOMICILE, DOCUMENT_VERIFICATION_STATUS.MATCHED, DOCUMENT_VERIFICATION_STATUS.PORTAL_VERIFIED]
    );

    // Check that all mandatory admission documents exist and are verified
    const [verifiedDocs] = await connection.execute(
      `SELECT doc_type, extracted_data, portal_verification_data FROM adm_student_documents
        WHERE student_id = ?
          AND verification_status IN (?, ?)`,
      [student.id, DOCUMENT_VERIFICATION_STATUS.MATCHED, DOCUMENT_VERIFICATION_STATUS.PORTAL_VERIFIED]
    );
    const verifiedTypes = new Set(verifiedDocs.map((d) => d.doc_type));
    const allMandatoryVerified = MANDATORY_ADMISSION_DOCUMENTS.every((t) => verifiedTypes.has(t));

    let finalStatus = student.overall_status;
    if (unmatched.length === 0 && allMandatoryVerified) {
      finalStatus = STUDENT_OVERALL_STATUS.VERIFIED;
      const [manualReviews] = await connection.execute(
        `SELECT reviewed_by FROM adm_student_documents
          WHERE student_id = ? AND reviewed_by IS NOT NULL
          ORDER BY reviewed_at DESC, id DESC LIMIT 1`,
        [student.id]
      );
      await connection.execute(
        `UPDATE adm_students SET overall_status = ?, verified_at = CURRENT_TIMESTAMP(3), verified_by = ? WHERE id = ?`,
        [STUDENT_OVERALL_STATUS.VERIFIED, manualReviews[0]?.reviewed_by || null, student.id]
      );
    } else {
      finalStatus = STUDENT_OVERALL_STATUS.UNDER_REVIEW;
      await connection.execute(
        `UPDATE adm_students SET overall_status = ?, verified_at = NULL, verified_by = NULL WHERE id = ?`,
        [finalStatus, student.id]
      );
    }

    // Sync student's legal full name and father's full name from verified documents
    await this.syncVerifiedStudentNames({
      studentId: student.id,
      connection,
      currentExtracted: extractedOcr,
      currentPortal: portalVerification,
    });

    if (docType === DOCUMENT_TYPES.CNIC_FRONT) {
      await this.queueStagedIdentityDocuments({ studentId: student.id, connection });
    }

    // Enqueue MIGRATE_GDRIVE outbox job to archive file and keep Cloudflare R2 / Inodes clean
    const [docRow] = await connection.execute(
      `SELECT storage_key, original_filename, file_mime FROM adm_student_documents WHERE id = ? AND student_id = ?`,
      [documentId, student.id]
    );

    if (docRow.length) {
      await dispatchJob({
        queueName: 'storage_migration',
        jobType: EVENT_TYPES.MIGRATE_GDRIVE,
        payload: {
          documentId,
          studentId: student.id,
          studentCnic: student.cnic || '0000000000000',
          filename: docRow[0].original_filename,
          r2Key: docRow[0].storage_key,
          fileMime: docRow[0].file_mime,
        },
        connection,
      });
    }

    return {
      status: 'MATCHED',
      overallStatus: finalStatus,
    };
  }

  static async queueStagedIdentityDocuments({ studentId, connection }) {
    const [stagedDocuments] = await connection.execute(
      `SELECT id FROM adm_student_documents
        WHERE student_id = ? AND doc_type <> ? AND verification_status = ?
          AND extracted_data IS NOT NULL`,
      [studentId, DOCUMENT_TYPES.CNIC_FRONT, DOCUMENT_VERIFICATION_STATUS.PENDING]
    );
    for (const doc of stagedDocuments) {
      await dispatchJob({
        queueName: 'verification_decisions',
        jobType: EVENT_TYPES.VERIFY_STAGED_DOCUMENT,
        payload: { documentId: doc.id, studentId },
        connection,
      });
    }
  }

  /**
   * Condition B: Discrepancy on Attempt 1-2
   */
  static async _handleAttemptDiscrepancy({ documentId, student, docType, attemptCount, discrepancyReason, connection }) {
    if (attemptCount >= TOKEN_CONFIG.MAX_ATTEMPTS || !student.phone_normalized) {
      return this._handleManualReviewEscalation({ documentId, student, discrepancyReason, connection });
    }

    // A background re-check (for example after a gazette upload) may evaluate
    // the same discrepancy more than once. Keep the existing upload window and
    // avoid minting or sending another link for a document already covered by
    // an active, unused token.
    const [activeTokenRows] = await connection.execute(
      `SELECT allowed_doc_types
         FROM adm_intake_tokens
        WHERE student_id = ?
          AND is_revoked = FALSE
          AND used_at IS NULL
          AND expires_at > CURRENT_TIMESTAMP(3)
        ORDER BY id DESC
        FOR UPDATE`,
      [student.id]
    );
    const hasActiveDocumentLink = activeTokenRows.some((row) => {
      const allowedTypes = typeof row.allowed_doc_types === 'string'
        ? JSON.parse(row.allowed_doc_types)
        : row.allowed_doc_types;
      return Array.isArray(allowedTypes) && allowedTypes.includes(docType);
    });
    if (hasActiveDocumentLink) {
      await connection.execute(
        `UPDATE adm_student_documents
            SET verification_status = ?, review_notes = ?
          WHERE id = ? AND student_id = ?`,
        [DOCUMENT_VERIFICATION_STATUS.DISCREPANCY, discrepancyReason, documentId, student.id]
      );
      await connection.execute(
        `UPDATE adm_students
            SET overall_status = ?, verified_at = NULL, verified_by = NULL
          WHERE id = ?`,
        [STUDENT_OVERALL_STATUS.DOCS_REQUESTED, student.id]
      );
      return {
        status: 'DISCREPANCY_LINK_ALREADY_ACTIVE',
        attemptCount,
        overallStatus: STUDENT_OVERALL_STATUS.DOCS_REQUESTED,
        discrepancyReason,
      };
    }

    await connection.execute(
      `UPDATE adm_student_documents
          SET verification_status = ?, review_notes = ?
        WHERE id = ? AND student_id = ?`,
      [DOCUMENT_VERIFICATION_STATUS.DISCREPANCY, discrepancyReason, documentId, student.id]
    );

    // Invalidate existing token
    await connection.execute(
      `UPDATE adm_intake_tokens SET is_revoked = TRUE WHERE student_id = ? AND used_at IS NOT NULL`,
      [student.id]
    );

    // Mint next attempt token
    const nextAttempt = attemptCount + 1;
    const newToken = await IntakeTokenService.generateToken({
      studentId: student.id,
      allowedDocTypes: [docType],
      attemptCount: nextAttempt,
      expiresInHours: 48,
      connection,
    });

    await connection.execute(
      `UPDATE adm_students
          SET overall_status = ?,
              verified_at = NULL,
              verified_by = NULL,
              discrepancy_notes = CONCAT(COALESCE(discrepancy_notes, ''), '\n[Attempt ', ?, ' Discrepancy]: ', ?)
        WHERE id = ?`,
      [STUDENT_OVERALL_STATUS.DOCS_REQUESTED, attemptCount, discrepancyReason, student.id]
    );

    // Dispatch WhatsApp alert to student
    const uploadUrl = buildPortalUrl(newToken.rawToken);
    const alertMessage = formatDiscrepancyMessage({
      studentName: student.full_name,
      docType,
      discrepancyReason,
      uploadUrl,
      attemptCount: nextAttempt,
      maxAttempts: TOKEN_CONFIG.MAX_ATTEMPTS,
      expiresInHours: 48,
    });

    await dispatchJob({
      queueName: 'whatsapp_outreach',
      jobType: EVENT_TYPES.WHATSAPP_MESSAGE,
      payload: {
        recipientPhone: student.phone_normalized,
        messageType: 'TRANSACTIONAL',
        messageText: alertMessage,
        metadata: {
          module: 'MODULE_3_VERIFICATION',
          studentId: student.id,
          attempt: nextAttempt,
        },
      },
      connection,
    });

    return {
      status: 'DISCREPANCY_REISSUED',
      nextAttempt,
      overallStatus: STUDENT_OVERALL_STATUS.DOCS_REQUESTED,
      discrepancyReason,
    };
  }

  /**
   * Condition C: Escalation to Manual Review
   */
  static async _handleManualReviewEscalation({ documentId, student, discrepancyReason, connection }) {
    await connection.execute(
      `UPDATE adm_student_documents
          SET verification_status = ?, review_notes = ?
        WHERE id = ? AND student_id = ?`,
      [DOCUMENT_VERIFICATION_STATUS.MANUAL_REVIEW, discrepancyReason, documentId, student.id]
    );

    await connection.execute(
      `UPDATE adm_students
          SET overall_status = ?,
              verified_at = NULL,
              verified_by = NULL,
              discrepancy_notes = CONCAT(COALESCE(discrepancy_notes, ''), '\n[Escalated to Manual Review]: ', ?)
        WHERE id = ?`,
      [STUDENT_OVERALL_STATUS.NEEDS_MANUAL_REVIEW, discrepancyReason, student.id]
    );

    return {
      status: 'ESCALATED_MANUAL_REVIEW',
      overallStatus: STUDENT_OVERALL_STATUS.NEEDS_MANUAL_REVIEW,
      discrepancyReason,
    };
  }

  /**
   * Consolidates and updates the student's legal full name and father's full name
   * from verified documents (CNIC_FRONT > FSC_MARKSHEET > MATRIC_MARKSHEET > DOMICILE / gazette).
   *
   * @param {Object} params
   * @param {number} params.studentId
   * @param {any} [params.connection=pool]
   * @param {Object} [params.currentExtracted]
   * @param {Object} [params.currentPortal]
   * @returns {Promise<{ fullName: string|null, fatherName: string|null }>}
   */
  static async syncVerifiedStudentNames({ studentId, connection = pool, currentExtracted = null, currentPortal = null } = {}) {
    if (!studentId) return { fullName: null, fatherName: null };

    try {
      let verifiedDocs = [];
      try {
        const [rows] = await connection.execute(
          `SELECT doc_type, extracted_data, portal_verification_data
             FROM adm_student_documents
            WHERE student_id = ?
              AND verification_status IN (?, ?)
            ORDER BY CASE doc_type
              WHEN 'CNIC_FRONT' THEN 1
              WHEN 'FSC_MARKSHEET' THEN 2
              WHEN 'MATRIC_MARKSHEET' THEN 3
              WHEN 'DOMICILE' THEN 4
              ELSE 5
            END ASC, id DESC`,
          [studentId, DOCUMENT_VERIFICATION_STATUS.MATCHED, DOCUMENT_VERIFICATION_STATUS.PORTAL_VERIFIED]
        );
        verifiedDocs = rows || [];
      } catch {
        verifiedDocs = [];
      }

      const { fullName, fatherName } = resolveBestVerifiedNames({
        verifiedDocs,
        currentExtracted,
        currentPortal,
      });

      if (fullName || fatherName) {
        await connection.execute(
          `UPDATE adm_students
              SET full_name = COALESCE(?, full_name),
                  father_name = COALESCE(?, father_name)
            WHERE id = ?`,
          [fullName, fatherName, studentId]
        );

        try {
          await connection.execute(
            `UPDATE mkt_leads l
               JOIN adm_students s ON s.lead_id = l.id
                SET l.full_name = COALESCE(?, l.full_name),
                    l.father_name = COALESCE(?, l.father_name)
              WHERE s.id = ?`,
            [fullName, fatherName, studentId]
          );
        } catch {
          // Non-blocking in mock mode
        }
      }

      return { fullName, fatherName };
    } catch {
      return { fullName: null, fatherName: null };
    }
  }
}
