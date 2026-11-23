const router = require('express').Router();
const bench = require('../controllers/benchStationController');
const requests = require('../controllers/matchController');
const rateLimit = require('../middleware/rateLimiter');

router.get('/status', bench.device, bench.status);
router.post('/unlock', rateLimit({ windowMs: 60000, max: 12, keyPrefix: 'bench-pin' }), bench.device, bench.unlock);
router.get('/data', bench.device, bench.access, bench.data);
router.post('/request', bench.device, bench.access, (req, res, next) => {
    if (!['LINEUP', 'SUBSTITUTION', 'TIMEOUT', 'CHALLENGE'].includes(req.body?.request_type)) return res.sendStatus(400);
    next();
}, requests.createRequest);
router.put('/requests/:requestId', bench.device, bench.access, bench.cancel);

module.exports = router;
