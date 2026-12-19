const { Router } = require('express');
const { body, query } = require('express-validator');

const { authenticateDriver }    = require('../middleware/auth');
const { apiLimiter }            = require('../middleware/rateLimiter');
const requireSubscription       = require('../middleware/requireSubscription');
const requireMeterAccess        = require('../middleware/requireMeterAccess');
const requireQueueAccess        = require('../middleware/requireQueueAccess');
const validate                  = require('../middleware/validate');
const { getProfile, updateProfile, getLogs, getTodayStatus, triggerSelf, removeFromQueue, removeFromRedZone } = require('../controllers/driverController');
const sosController             = require('../controllers/sosController');
const driverPushController      = require('../controllers/driverPushController');
const driverMessagesController  = require('../controllers/driverMessagesController');
const meterTripController       = require('../controllers/meterTripController');
const meterRatesController      = require('../controllers/meterRatesController');
const meterSubscriptionController = require('../controllers/meterSubscriptionController');
const queueSubscriptionController = require('../controllers/queueSubscriptionController');

const router = Router();

router.use(apiLimiter);
router.use(authenticateDriver);

// Profile is intentionally NOT behind requireSubscription — the frontend needs
// it on boot to determine which state screen to show (verify email / billing).
router.get('/profile', getProfile);

// SOS endpoints — INTENTIONALLY bypass requireSubscription. A driver in
// trouble must be able to summon help regardless of email verification or
// billing status. Auth is still required (authenticateDriver above).
router.post('/sos',                       sosController.create);
router.get( '/sos/open',                  sosController.getOpenForDriver);
router.post('/sos/:id/location',          sosController.pushLocation);
router.post('/sos/:id/live-tracking',     sosController.setLiveTracking);
router.post('/sos/:id/cancel',            sosController.cancel);

// Driver messages / announcements — INTENTIONALLY bypass requireSubscription so
// the admin can always reach a driver (account notices, billing reminders,
// outage alerts) even if their email is unverified or their subscription lapsed.
// Auth is still required (authenticateDriver above).
// '/messages/read-all' is declared before '/messages/:id/read' to read clearly,
// though the paths don't actually collide (different segment counts).
router.get( '/messages',              driverMessagesController.list);
router.get( '/messages/unread-count', driverMessagesController.unreadCount);
router.post('/messages/read-all',     driverMessagesController.markAllRead);
router.post('/messages/:id/read',     driverMessagesController.markRead);

// All other driver endpoints require a verified email + active subscription.
router.use(requireSubscription);

router.put(
  '/profile',
  [
    body('scheduledTime')
      .optional({ checkFalsy: true })
      .matches(/^([01]\d|2[0-3]):[0-5]\d$/)
      .withMessage('scheduledTime must be a valid HH:MM time (00:00–23:59)'),
    body('scheduledDays')
      .optional({ checkFalsy: true })
      .matches(/^[0-6](,[0-6]){0,6}$/)
      .withMessage('scheduledDays must be comma-separated day numbers 0–6'),
    body('newAppPassword')
      .optional({ checkFalsy: true })
      .isLength({ min: 6 })
      .withMessage('New password must be at least 6 characters'),
    body('currentPassword')
      .optional({ checkFalsy: true })
      .notEmpty(),
  ],
  validate,
  updateProfile,
);

// Queue/bot routes — require the QUEUE service (requireQueueAccess), so a
// meter-only subscriber (active sub, no queue item) is correctly locked out of
// queue features even though requireSubscription passes. Note: PUT /profile above
// is intentionally NOT gated here — meter-only drivers still change their name /
// password there, and any schedule fields they set are harmless (the bot gates on
// queue_access via Driver.gateServiceableStatus).
router.get('/logs',            requireQueueAccess, getLogs);
router.get('/status/today',    requireQueueAccess, getTodayStatus);
router.post('/trigger',        requireQueueAccess, triggerSelf);
router.post('/remove-queue',   requireQueueAccess, removeFromQueue);
router.post('/redzone-remove', requireQueueAccess, removeFromRedZone);

// Dispatch push notifications — opt-in per device.
router.get( '/push/config',       driverPushController.config);
router.post('/push/subscribe',    driverPushController.subscribe);
router.post('/push/unsubscribe',  driverPushController.unsubscribe);

// Taxi Meter add-on ($16/mo) — buy / drop the add-on. These are NOT behind
// requireMeterAccess (you subscribe precisely because you lack access), but they
// DO require an active main subscription (requireSubscription, above).
router.post('/meter/subscribe', meterSubscriptionController.subscribe);
router.post('/meter/cancel',    meterSubscriptionController.cancel);

// Queue Management service — add / drop queue on an existing subscription (the
// mirror of the meter routes). NOT behind requireQueueAccess (you subscribe
// precisely because you lack it), but behind requireSubscription (above).
router.post('/queue/subscribe', queueSubscriptionController.subscribe);
router.post('/queue/cancel',    queueSubscriptionController.cancel);

// Taxi-meter trip history. Gated by requireMeterAccess — the meter is a paid
// add-on. Writes are idempotent on client_trip_id so an offline-queued trip can
// be re-synced safely.
router.post(
  '/meter/trips',
  requireMeterAccess,
  [
    body('client_trip_id').isString().trim().isLength({ min: 1, max: 64 }),
    body('started_at').isISO8601(),
    body('ended_at').isISO8601(),
    body('duration_seconds').optional().isNumeric(),
    body('total_miles').optional().isNumeric(),
    body('billed_miles').optional().isNumeric(),
    body('waiting_seconds').optional().isNumeric(),
    body('start_lat').optional({ nullable: true }).isFloat({ min: -90,  max: 90  }),
    body('start_lng').optional({ nullable: true }).isFloat({ min: -180, max: 180 }),
    body('end_lat').optional({ nullable: true }).isFloat({ min: -90,  max: 90  }),
    body('end_lng').optional({ nullable: true }).isFloat({ min: -180, max: 180 }),
    body('fare_total').optional().isNumeric(),
  ],
  validate,
  meterTripController.create,
);
router.get('/meter/trips',       requireMeterAccess, meterTripController.list);
router.get('/meter/trips/years', requireMeterAccess, meterTripController.years);

// Current rates of fare (admin-managed). The meter runs off these — read-only to
// the driver. Gated like the rest of the meter (a paid feature).
router.get('/meter/rates',       requireMeterAccess, meterRatesController.getForDriver);

// Address autocomplete for the estimate's From/To boxes (suggest → retrieve).
router.get(
  '/meter/geocode-suggest',
  requireMeterAccess,
  [
    query('q').isString().trim().isLength({ min: 1, max: 200 }),
    query('session').optional().isString().trim().isLength({ max: 64 }),
    query('lat').optional().isFloat({ min: -90,  max: 90  }),
    query('lng').optional().isFloat({ min: -180, max: 180 }),
  ],
  validate,
  meterTripController.geocodeSuggest,
);
router.get(
  '/meter/geocode-retrieve',
  requireMeterAccess,
  [
    query('id').isString().trim().isLength({ min: 1, max: 200 }),
    query('session').optional().isString().trim().isLength({ max: 64 }),
  ],
  validate,
  meterTripController.geocodeRetrieve,
);

// Upfront fare estimate — resolve a FROM and a TO point (coords or text) + route.
router.get(
  '/meter/estimate',
  requireMeterAccess,
  [
    query('from').optional().isString().trim().isLength({ max: 200 }),
    query('to').optional().isString().trim().isLength({ max: 200 }),
    query('fromLat').optional().isFloat({ min: -90,  max: 90  }),
    query('fromLng').optional().isFloat({ min: -180, max: 180 }),
    query('toLat').optional().isFloat({ min: -90,  max: 90  }),
    query('toLng').optional().isFloat({ min: -180, max: 180 }),
    query('lat').optional().isFloat({ min: -90,  max: 90  }),
    query('lng').optional().isFloat({ min: -180, max: 180 }),
  ],
  validate,
  meterTripController.estimate,
);

module.exports = router;
