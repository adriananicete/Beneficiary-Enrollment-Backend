import { getPool } from "../config/db.js";
import EnrollmentService from "../services/enrollmentService.js";
import { AppError } from "../utils/AppError.js";
import { isInvitationToken } from "./validateIdParam.js";
import { verifyToken } from "./verifyToken.js";

export const createAllowInvitationOrSession = ({ getPool, openInvitation, requireSession }) =>
  async (req, res, next) => {
    const { token } = req.query;

    if (!token) return requireSession(req, res, next);

    if (!isInvitationToken(token))
      return next(new AppError("Invitation not found", 404));

    try {
      const pool = await getPool();
      await openInvitation(pool, token);
    } catch (error) {
      return next(error);
    }

    next();
  };

export const allowInvitationOrSession = createAllowInvitationOrSession({
  getPool,
  openInvitation: EnrollmentService.openInvitation,
  requireSession: verifyToken,
});
