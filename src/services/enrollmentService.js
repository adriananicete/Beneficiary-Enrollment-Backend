import { sql } from "../config/db.js";
import ClientModel from "../models/clientModel.js";
import AddressModel from "../models/addressModel.js";
import EmployerModel from "../models/employerModel.js";
import ApplicationModel from "../models/applicationModel.js";
import BeneficiaryModel from "../models/beneficiaryModel.js";
import AgreementModel from "../models/agreementModel.js";
import UserModel from "../models/userModel.js";
import ReferenceModel from "../models/referenceModel.js";
import InvitationModel from "../models/invitationModel.js";
import SignatureModel from "../models/signatureModel.js";
import bcrypt from "bcrypt";
import { EMPLOYEE_ROLE_ID } from "../utils/constants.js";
import { sendConfirmationEmail, sendHrEnrollmentEmail } from "./emailService.js";
import { autoCertificateFor } from "./certificateService.js";
import { AppError } from "../utils/AppError.js";
import { ageAtLastBirthday } from "../utils/validateBirthdate.js";
import crypto from "crypto";
import config from "../config/env.js";

// The invitation behind a public link, refused the way GET /enrollment/invitation
// refuses it: not found, expired, or already used. Shared by the submit and by
// the classification list, so the form cannot list a company's classes for a
// link it would refuse to submit.
const openInvitation = async (pool, token) => {
  const invitation = await InvitationModel.getInvitationByToken(pool, token)
  if(!invitation) throw new AppError("Invitation not found", 404);
  // Truthiness rather than === 0 and === 1. Both columns are computed in the
  // procedure, and the two procedures that compute them do not agree on the
  // type: usp_sel_enrollment_invitation_by_token returns a bare 1, an INT,
  // while usp_sel_enrollment_invitations_by_user CASTs to BIT, which mssql
  // hands back as a boolean. A strict comparison is correct against one and
  // silently false against the other — which is exactly how the resend guard
  // died, fixed in c71abc7.
  //
  // These two are on the public submit path, so a dead guard here would accept
  // an expired invitation or a second enrollment. Written this way they hold
  // whichever type arrives, and survive the procedure being rewritten.
  if(!invitation.is_valid) throw new AppError("This invitation has expired. Please ask your HR to resend it.", 410);
  if(invitation.is_enrolled) throw new AppError("You have already submitted an enrollment", 409);

  return invitation;
};

const getEmployersForInvitation = async (pool, token) => {
  const invitation = await openInvitation(pool, token);
  const employers = await ReferenceModel.getEmployers(pool);

  return employers.filter((row) => String(row.employer_id) === String(invitation.employer_id));
};

// The class and the affiliate the employee is enrolled under. HR assigns both
// on the invitation (branch 6 of the onboarding effort), so the form's values
// are ignored, not compared, the same rule as the company and the email.
//
// An invitation sent before branch 6 has no class: the employee chooses one,
// from their company's active list (branch 1). Its affiliate is NULL, the
// company itself.
//
// `activeClasses` is the invitation's company's active list. One sentence for
// a body class that does not exist, is retired, or is another company's: the
// employee fixes all three the same way. An assigned class that has been
// retired since is HR's to fix (Adrian, 2026-10-15).
export const assignedClassAndAffiliate = (invitation, body, activeClasses) => {
  const active = new Set(activeClasses.map((c) => String(c.classification_id)));
  const affiliate_id = invitation.affiliate_id ?? null;

  if (invitation.classification_id != null) {
    if (!active.has(String(invitation.classification_id)))
      throw new AppError("Your classification is no longer available. Please contact your HR.", 409);

    return { classification_id: invitation.classification_id, affiliate_id };
  }

  if (!body.classification_id)
    throw new AppError("classification_id is required", 400);

  // usp_ins_insurance_enrollment refuses another company's class as well
  // (50180, DBA request 23), so this is not the only guard.
  if (!active.has(String(body.classification_id)))
    throw new AppError("That classification is not available for your company", 400);

  return { classification_id: body.classification_id, affiliate_id };
};

// The Employee ID the employee enrolls under. HR's, when the invitation carries
// one (DBA request 32), whatever the form sent, so nobody can enroll under
// another person's ID; it becomes their login. Otherwise the form's, as before.
export const assignedEmployeeId = (invitation, body) => invitation.employee_id_number || body.employee_id_number;

export const NO_LOGIN_PREFIX = "Your company is not set up for enrollment yet. Please contact your HR.";

// The login the employee gets: their company's prefix, a hyphen, and the
// Employee ID as issued (DBA request 40, decided 2026-11-23). Two companies may
// issue the same ID; their prefixes keep the usernames apart. The prefix comes
// from the invitation's company. A company without one cannot have invited
// anybody since request 40 (50266), so only an older invitation meets this.
export const loginUsernameOf = (invitation, employeeId) => {
  if (!invitation.company_prefix) throw new AppError(NO_LOGIN_PREFIX, 409);

  return `${invitation.company_prefix}-${employeeId}`;
};

export const ALREADY_ENROLLED_AS_HR =
  "You are already enrolled with your HR account. Sign in as HR to see your enrollment.";

// The account an enrollment gives its person, inside the enrollment's
// transaction (DBA request 31, ported from the teammates).
//
// An HR person of the invited company who enrolls themselves already has an
// account. sec.us01_usp_link_hr_client links it to the new client record, no
// second account is made and no password issued: they keep signing in as HR.
// Everybody else gets an Employee account and a temporary password, as before.
//
// An HR account already linked to another client record is refused by the
// procedure (50222, mapped to 409). The account is still read back: until
// request 31's fix is proven on UAT, a link that did not take must refuse the
// enrollment rather than leave it with no way to sign in. The caller rolls back.
//
// The Employee ID does not become an HR person's login: their HR username stays.
export const accountFor = async (transaction, enrollmentData, clientId) => {
  const hrUserId = await UserModel.linkHrClient(transaction, {
    clientId,
    emailAddress: String(enrollmentData.email_address).trim(),
    employerId: enrollmentData.employer_id,
    linkedBy: "system",
  });

  if (hrUserId) {
    const linked = await UserModel.findUserById(transaction, hrUserId);

    if (String(linked?.client_id) !== String(clientId)) throw new AppError(ALREADY_ENROLLED_AS_HR, 409);

    return { hrUsername: linked.us01_username };
  }

  const tempPassword = crypto.randomBytes(9).toString("base64").slice(0, 12);
  const hashedPassword = await bcrypt.hash(tempPassword, 10);

  const userId = await UserModel.createUser(transaction, {
    us01_username: enrollmentData.username,
    us01_password: hashedPassword,
    us01_first_name: enrollmentData.first_name,
    us01_middle_name: enrollmentData.middle_name,
    us01_last_name: enrollmentData.last_name,
    us01_must_change_password: 1,
    us01_email_address: enrollmentData.email_address,
    client_id: clientId,
    us01_created_by: "system",
  });

  await UserModel.assignRole(transaction, userId, {
    us02_role_id: EMPLOYEE_ROLE_ID,
    us04_assigned_by: "system",
  });

  return { tempPassword };
};

// The confirmation for the account accountFor made. An HR person is told their
// login is the HR login they already have, at the site's root as in the HR
// account email, with no password. Anyone else gets their new account's.
// What the confirmation carries, from the enrollment as submitted. Its own
// function so the username in it can be tested: the call is after the commit,
// which no test drives, and the email is where the employee learns their login.
export const confirmationMailOf = (enrollmentData, policyNo, certificate) => ({
  to: enrollmentData.email_address,
  policyNo,
  firstName: enrollmentData.first_name,
  username: enrollmentData.username,
  attachments: certificate ? [certificate] : [],
});

// `username` is the new account's login, PREFIX-ID since DBA request 40: the
// email is where the employee learns it.
export const sendEnrollmentConfirmation = (
  account,
  { to, policyNo, firstName, username, attachments },
  senders = { employee: sendConfirmationEmail, hr: sendHrEnrollmentEmail },
) =>
  account.hrUsername
    ? senders.hr({ to, policyNo, firstName, username: account.hrUsername, loginUrl: config.appUrl, attachments })
    : senders.employee({
        to,
        policyNo,
        firstName,
        username,
        password: account.tempPassword,
        loginUrl: `${config.appUrl}/employee-login`,
        attachments,
      });

// Takes the pool, like every other service since PR #102. The controller
// fetches it; this decides.
//
// Everything down to `new sql.Transaction(pool)` is a refusal, and every one of
// them is tested. The transaction body is not, deliberately — its correctness
// is about whether the database agrees with us on insert order and procedure
// contracts, and a fake transaction would agree with whatever we told it. Two
// defects on 2026-09-08 were exactly that failure. The rollback itself was
// proven end to end on 2026-09-04, when a duplicate beneficiary name answered
// 409 and left nothing behind.
const createEnrollment = async (pool, enrollmentData) => {
  const invitation = await openInvitation(pool, enrollmentData.token);

  enrollmentData.employer_id = invitation.employer_id;
  enrollmentData.email_address = invitation.email_address;

  // The company's limit on online enrollment, employers.online_enrollment_max_age
  // (DBA request 23): the oldest age, at last birthday, that may enroll here.
  // NULL means no limit beyond validateBirthdate's 18–100. ABCC's is 65 until
  // its age rules are built (branch 9): a full amount the contract would not
  // pay must not be snapshotted. The limit itself never leaves the backend;
  // the public invitation lookup answers field by field (branch 0).
  const maxAge = invitation.online_enrollment_max_age;
  if (maxAge !== null && maxAge !== undefined && ageAtLastBirthday(enrollmentData.birthdate) > maxAge)
    throw new AppError("Your enrollment cannot be completed online. Please contact your HR.", 409);

  const employers = await ReferenceModel.getEmployers(pool);

  const employerSet = new Set(employers.map((r) => String(r.employer_id)));
  if (!employerSet.has(String(enrollmentData.employer_id)))
    throw new AppError("Invalid or inactive employer", 400);

  // The invitation's company's classes, never the form's company.
  const classifications = await ReferenceModel.getClassificationsByEmployer(
    pool,
    invitation.employer_id,
  );

  // Overwritten whatever the form sent, the affiliate included even when it is
  // null: every model below reads both from enrollmentData.
  const { classification_id, affiliate_id } = assignedClassAndAffiliate(
    invitation,
    enrollmentData,
    classifications,
  );
  enrollmentData.classification_id = classification_id;
  enrollmentData.affiliate_id = affiliate_id;

  // Before the username check below, which must judge the ID that is used.
  enrollmentData.employee_id_number = assignedEmployeeId(invitation, enrollmentData);
  enrollmentData.username = loginUsernameOf(invitation, enrollmentData.employee_id_number);

  // The third reference id, checked the same way as the two above. It was the
  // only one going unvalidated, and six fabricated barangay codes reached the
  // database through the gap — see PARK.md.
  //
  // It fails silently in both directions, which is what makes it worth a query:
  // nothing errors on the way in, and the address still displays afterwards
  // because full_address and zip_code are stored separately. Only brgy_name,
  // city_municipality_name, province_name and region_name come back NULL.
  const barangayIsReal = await ReferenceModel.barangayExists(
    pool,
    enrollmentData.barangay_id,
  );
  if (!barangayIsReal)
    throw new AppError("Invalid barangay", 400);

  // The whole login, prefix and all: the same ID at another company is a
  // different username, and is not refused.
  const userNameExists = await UserModel.checkUsernameExists(
    pool,
    enrollmentData.username,
  );
  if (userNameExists)
    throw new AppError("Employee ID number already exists", 409);

  const transaction = new sql.Transaction(pool);
  await transaction.begin();

  try {
    const clientId = await ClientModel.insertClient(transaction, {
      ...enrollmentData,
      created_by: "system",
    });

    // Inside the transaction, immediately after the client it belongs to. That
    // placement is the whole design: the signature commits with the enrollment
    // or nothing is written at all.
    //
    // The alternative — a file written before or after the transaction — is
    // what made storage location and write order two of the five open
    // questions in PARK.md. Keeping the bytes in the database answered both by
    // removing them.
    if (enrollmentData.signature) {
      await SignatureModel.insertSignature(transaction, {
        client_id: clientId,
        content: enrollmentData.signature.content,
        mime_type: enrollmentData.signature.mimeType,
        byte_size: enrollmentData.signature.byteSize,
        sha256: enrollmentData.signature.sha256,
        source: enrollmentData.signature.source,
        created_by: "system",
      });
    }

    const clientAddressId = await AddressModel.insertClientAddress(
      transaction,
      clientId,
      { ...enrollmentData, created_by: "system" },
    );

    const clientEmployerId = await EmployerModel.insertClientEmployer(
      transaction,
      { ...enrollmentData, client_id: clientId, is_current: true },
    );

    const { enrollmentId, policyNo } = await ApplicationModel.insertApplication(
      transaction,
      {
        ...enrollmentData,
        client_id: clientId,
        client_employer_id: clientEmployerId,
        created_by: "system",
      },
    );

    for (let beneficiary of enrollmentData.beneficiaries) {
      await BeneficiaryModel.insertBeneficiary(transaction, {
        ...beneficiary,
        enrollment_id: enrollmentId,
        created_by: "system",
      });
    }

    await AgreementModel.insertAgreements(transaction, clientId, {
      ...enrollmentData,
      agreement_type: "privacy",
      agreement_version: 1.0,
      accepted: enrollmentData.consent_privacy,
      created_by: "system",
    });

    await AgreementModel.insertAgreements(transaction, clientId, {
      ...enrollmentData,
      agreement_type: "term",
      agreement_version: 1.0,
      accepted: enrollmentData.consent_terms,
      created_by: "system",
    });

    const account = await accountFor(transaction, enrollmentData, clientId);

    await transaction.commit();

    // Built after the commit and read back from the database, so it certifies
    // what was stored. autoCertificateFor never rejects: a certificate that
    // cannot be built costs the employee the attachment, never the email with
    // their temporary password in it. It is null, and nothing is built, when
    // the company has turned the automatic certificate off (DBA request 19).
    const certificate = await autoCertificateFor(pool, clientId);

    try {
      await sendEnrollmentConfirmation(account, confirmationMailOf(enrollmentData, policyNo, certificate));
    } catch (error) {
      console.error("Confirmation email failed:", {
        client_id: clientId,
        email: enrollmentData.email_address,
        error,
      });
    }

    return { clientId, enrollmentId, policyNo };
  } catch (error) {
    await transaction.rollback();
    console.error("Service Error:", error);
    throw error;
  }
};

// HR's and the Administrator's detail. It includes an enrollment closed when
// the employment ended (DBA request 39), with employment_end_reason and
// employment_end_date, so HR still sees the person.
const getFullEnrollmentDetails = async (pool, clientId) => {
  const enrollmentDetails = await ClientModel.getEnrollmentByClientId(
    pool,
    clientId,
    { includeEnded: true },
  );

  if (!enrollmentDetails || enrollmentDetails.length === 0)
    throw new AppError("Enrollment not found", 404);

  const enrollmentBenefitsById =
    await ClientModel.getEnrollmentBenefitsByClientId(pool, clientId, { includeEnded: true });

  return {
    enrollment: enrollmentDetails,
    benefits: enrollmentBenefitsById,
  };
};

export default {
  openInvitation,
  getEmployersForInvitation,
  createEnrollment,
  getFullEnrollmentDetails,
};
