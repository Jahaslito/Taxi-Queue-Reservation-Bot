const { Router } = require('express');
const { body }   = require('express-validator');

const { loginLimiter }           = require('../middleware/rateLimiter');
const { authenticateDriver }     = require('../middleware/auth');
const { auditLogin }             = require('../middleware/loginAudit');
const validate                   = require('../middleware/validate');
const {
  registerDriver,
  verifySanCredentials,
  loginDriver,
  loginAdmin,
  logout,
  forgotPassword,
  resetDriverPassword,
  verifyEmail,
  resendVerification,
  createCheckoutSession,
  syncSubscription,
  reactivateCheckout,
  resumeSubscription,
  billingPortal,
} = require('../controllers/authController');

const router = Router();

// ─── Driver register ──────────────────────────────────────────────────────────
router.post(
  '/driver/register',
  loginLimiter,
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('appPassword').notEmpty().withMessage('App password is required'),
    // SAN fields are conditionally required (queue signups) — enforced in the
    // controller, which knows the chosen services. Meter-only signups omit them.
    body('sanUsername').optional({ checkFalsy: true }).trim(),
    body('sanPassword').optional({ checkFalsy: true }),
    body('vehicleNumber').optional({ checkFalsy: true }).trim(),
    // Schedule is configured after registration (time-based OR position-based)
    // via the dashboard, so these fields are optional here. The registration
    // endpoint just creates the account with no schedule set.
    body('scheduledTime')
      .optional({ checkFalsy: true })
      .matches(/^([01]\d|2[0-3]):[0-5]\d$/)
      .withMessage('scheduledTime must be a valid HH:MM time (00:00–23:59)'),
    body('scheduledDays')
      .optional({ checkFalsy: true })
      .matches(/^[0-6](,[0-6]){0,6}$/)
      .withMessage('scheduledDays must be comma-separated day numbers 0–6'),
    // Email is required for billing — Stripe needs a valid address
    body('email').isEmail().withMessage('A valid email address is required'),
  ],
  validate,
  registerDriver,
);

// ─── Test SAN eDispatch credentials (pre-registration) ──────────────────────────
// Public + rate-limited (loginLimiter). Lets the signup form confirm the SAN
// username/password work before the Register button is enabled.
router.post(
  '/verify-san',
  loginLimiter,
  [
    body('sanUsername').trim().notEmpty().withMessage('SAN username is required'),
    body('sanPassword').notEmpty().withMessage('SAN password is required'),
    body('vehicleNumber').optional({ checkFalsy: true }).trim(),
  ],
  validate,
  verifySanCredentials,
);

// ─── Driver login ─────────────────────────────────────────────────────────────
// auditLogin goes FIRST so the Login Activity log also sees attempts the
// limiter (429) or validator (400) reject. It records after the response is
// sent and can't change it.
router.post(
  '/driver/login',
  auditLogin('driver'),
  loginLimiter,
  [
    body('appPassword').notEmpty().withMessage('Password is required'),
    body('email').optional({ checkFalsy: true }).isEmail().withMessage('Invalid email format'),
  ],
  validate,
  loginDriver,
);

// ─── Admin login ──────────────────────────────────────────────────────────────
router.post(
  '/admin/login',
  auditLogin('admin'),
  loginLimiter,
  [
    body('username').trim().notEmpty().withMessage('Username is required'),
    body('password').notEmpty().withMessage('Password is required'),
  ],
  validate,
  loginAdmin,
);

// ─── Email verification ───────────────────────────────────────────────────────
// GET link clicked from email — redirects back to the SPA with ?verified=success|expired
router.get('/driver/verify-email', verifyEmail);

// Resend verification (driver must be logged in)
router.post('/driver/resend-verification', authenticateDriver, resendVerification);

// ─── Password reset ───────────────────────────────────────────────────────────
// Step 1: request — sends email with reset link
router.post(
  '/driver/forgot-password',
  loginLimiter,
  [body('email').isEmail().withMessage('Valid email is required')],
  validate,
  forgotPassword,
);

// Step 2: confirm — token + new password (linked from the reset email)
router.post(
  '/driver/reset-password',
  loginLimiter,
  [
    body('token').notEmpty().withMessage('Reset token is required'),
    body('newPassword').isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),
  ],
  validate,
  resetDriverPassword,
);

// ─── Stripe Billing ───────────────────────────────────────────────────────────
// Create a Checkout Session → returns { url } for the frontend to redirect to.
// May instead return { already_subscribed, subscription_status } when Stripe
// already holds a live subscription (duplicate-checkout guard).
router.post('/driver/create-checkout', authenticateDriver, createCheckoutSession);

// Verify the subscription directly against Stripe and sync the driver row.
// Used by the paywall (checkout return, app re-focus, manual refresh) so access
// doesn't depend on webhook delivery. Returns { subscription_status }.
router.post('/driver/sync-subscription', authenticateDriver, syncSubscription);

// Reactivate a past_due subscription → re-collect card via setup-mode Checkout,
// then settle the open invoice immediately (webhook). Returns { url }.
router.post('/driver/reactivate-checkout', authenticateDriver, reactivateCheckout);

// Undo a scheduled "cancel at period end" during the grace window → keeps the
// live subscription running, no new charge. Returns { ok, subscription_status }.
router.post('/driver/resume-subscription', authenticateDriver, resumeSubscription);

// Open the Stripe Customer Portal → returns { url } for managing billing
router.post('/driver/billing-portal', authenticateDriver, billingPortal);

// ─── Logout ───────────────────────────────────────────────────────────────────
router.post('/logout', logout);

module.exports = router;
