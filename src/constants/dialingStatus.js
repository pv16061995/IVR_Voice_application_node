/**
 * Dialing.Status — outcome + worker lifecycle (single tinyint).
 *
 * 0 = Pending  — in queue, not dialed yet
 * 1 = Success  — call completed (answered path finished normally)
 * 2 = Failure  — no answer / early drop / error / not billable completion
 * 3 = In-flight — worker holds the row while dial/IVR is active (not a final outcome)
 *
 * You cannot use 1 for both “dialing” and “success” without another column or extra state.
 */
module.exports = {
    PENDING: 0,
    SUCCESS: 1,
    FAILURE: 2,
    IN_FLIGHT: 3
};
