import { isAdminUser } from '../lib/admin.js';
import { createRouter } from '../lib/asyncHandler.js';

const router = createRouter();

// Lets the frontend know whether the current user is exempt from the
// one-project-per-user limit (server/routes/generate.js) — needed so the
// dashboard/new-project page can decide whether to show "New Project" for
// an admin who already has projects, vs. redirecting everyone else to their
// existing one. The limit itself is enforced server-side regardless of
// what the frontend does with this.
router.get('/', (req, res) => {
  res.json({
    id: req.user.id,
    email: req.user.email,
    isAdmin: isAdminUser(req.user.id),
    // false in LOCAL_MODE (no GitHub/deploy configured) — the UI hides
    // Publish instead of offering a button that can only fail.
    publishingEnabled: process.env.LOCAL_MODE !== 'true',
  });
});

export default router;
