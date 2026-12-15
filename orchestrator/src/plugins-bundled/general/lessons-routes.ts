/**
 * The Learning tile's read route (`lesson-summary.ts`).
 *
 * Only a signed-in person (a session, or a paired device) may read it. The
 * daemon auth middleware answers an anonymous caller with 401 and
 * `{ error: 'unauthorized' }`, including on the first-run loopback once this
 * handler sees no identity. A daemon token, a mission token or any other
 * caller is 403. The handler does not write and does not call a model.
 *
 * GET  /api/lessons/summary
 * POST /api/lessons/patterns/:id/confirm-wording
 * POST /api/lessons/patterns/:id/undo-adoption
 * POST /api/lessons/patterns/:id/keep
 * POST /api/lessons/patterns/:id/mark   { tag: 'helpful' | 'harmful' }
 * POST /api/lessons/patterns/:id/pin    { pinned }
 *
 * The POSTs are the only writes: the person takes a model's wording over, takes back one the
 * evaluator took over by itself, keeps showing a rule that
 * went quiet, says whether a rule helps or does harm (harm switches it off at once), or pins it. Same gate, because either line reaches every task of every project: never
 * an agent, a mission or the daemon token, which could otherwise approve what a model wrote from a
 * page, or bring back a rule the person let go.
 *
 * The learned skill drafts (`learned-skills.ts`), under the same rule: only the person reads them,
 * rewrites them, approves the exact text by its digest or takes an approval back. An agent's
 * token never does, whoever launched it: what an agent learned is never approved by an agent.
 *
 * GET  /api/lessons/skills
 * PUT  /api/lessons/skills/:id          { content }
 * POST /api/lessons/skills/:id/approve  { digest }
 * POST /api/lessons/skills/:id/revoke
 */
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError, type ApiErrorBody } from '../../api-error.js';
import { confirmAdvice, keepRule, markRule, PINNED_MAX, pinRule, undoAdoption } from '../../lesson-patterns.js';
import {
  approveLearnedSkill, LEARNED_SKILL_MAX_CHARS, listLearnedSkills, revokeLearnedSkill, setLearnedSkillContent,
  type LearnedSkillErrorCode, type LearnedSkillResult,
} from '../../learned-skills.js';
import { lessonSummary } from '../../lesson-summary.js';
import { isPersonAuth } from '../../users/identity.js';

const PatternIdSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/);

const MarkSchema = z.object({ tag: z.enum(['helpful', 'harmful']) }).strict();
const PinSchema = z.object({ pinned: z.boolean() }).strict();

function personOnly(req: Request, res: Response): boolean {
  if (!req.auth) {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }
  if (isPersonAuth(req.auth) && req.auth.user) return true;
  res.status(403).json(apiError('lessons_not_person', 'only the signed-in person may read what was learned'));
  return false;
}

const ContentSchema = z.object({ content: z.string().min(1).max(LEARNED_SKILL_MAX_CHARS) }).strict();
const DigestSchema = z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

/** Each code spelled out: a computed code would escape the check that every code has a message. */
function errorBody(code: LearnedSkillErrorCode, message: string): ApiErrorBody {
  switch (code) {
    case 'lessons_skill_not_found': return apiError('lessons_skill_not_found', message);
    case 'lessons_skill_digest_mismatch': return apiError('lessons_skill_digest_mismatch', message);
    case 'lessons_skill_forbidden_metadata': return apiError('lessons_skill_forbidden_metadata', message);
    case 'lessons_skill_invalid': return apiError('lessons_skill_invalid', message);
    case 'lessons_skill_limit': return apiError('lessons_skill_limit', message);
  }
}

function answer(res: Response, result: LearnedSkillResult): void {
  if (result.ok) res.json({ skill: result.skill });
  else res.status(result.status).json(errorBody(result.code, result.message));
}

function invalid(res: Response, message: string): void {
  res.status(400).json(apiError('lessons_skill_invalid', message));
}

export function registerLessonRoutes(app: Router): void {
  app.get('/api/lessons/summary', (req, res) => {
    if (!personOnly(req, res)) return;
    res.json(lessonSummary());
  });

  app.post('/api/lessons/patterns/:id/confirm-wording', (req, res) => {
    if (!personOnly(req, res)) return;
    const id = PatternIdSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json(apiError('lessons_bad_pattern', 'the pattern id is not valid'));
      return;
    }
    if (!confirmAdvice(id.data)) {
      res.status(404).json(apiError('lessons_no_wording', 'no wording waits on this pattern'));
      return;
    }
    res.json({ confirmed: true });
  });

  app.post('/api/lessons/patterns/:id/undo-adoption', (req, res) => {
    if (!personOnly(req, res)) return;
    const id = PatternIdSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json(apiError('lessons_bad_pattern', 'the pattern id is not valid'));
      return;
    }
    if (!undoAdoption(id.data)) {
      res.status(404).json(apiError('lessons_not_adopted', 'the evaluator took nothing over on this pattern'));
      return;
    }
    res.json({ undone: true });
  });

  app.post('/api/lessons/patterns/:id/keep', (req, res) => {
    if (!personOnly(req, res)) return;
    const id = PatternIdSchema.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json(apiError('lessons_bad_pattern', 'the pattern id is not valid'));
      return;
    }
    if (!keepRule(id.data)) {
      res.status(404).json(apiError('lessons_not_quiet', 'this rule is not quiet'));
      return;
    }
    res.json({ kept: true });
  });

  app.post('/api/lessons/patterns/:id/mark', (req, res) => {
    if (!personOnly(req, res)) return;
    const id = PatternIdSchema.safeParse(req.params.id);
    const body = MarkSchema.safeParse(req.body ?? {});
    if (!id.success || !body.success) {
      res.status(400).json(apiError('lessons_bad_pattern', "expected a pattern id and { tag: 'helpful' | 'harmful' }"));
      return;
    }
    const rule = markRule(id.data, { subject: 'person', source: 'person', tag: body.data.tag });
    if (!rule) {
      res.status(404).json(apiError('lessons_no_rule', 'no such rule'));
      return;
    }
    res.json({ helpful: rule.helpful, harmful: rule.harmful, quiet: rule.dormant_at !== null });
  });

  app.post('/api/lessons/patterns/:id/pin', (req, res) => {
    if (!personOnly(req, res)) return;
    const id = PatternIdSchema.safeParse(req.params.id);
    const body = PinSchema.safeParse(req.body ?? {});
    if (!id.success || !body.success) {
      res.status(400).json(apiError('lessons_bad_pattern', 'expected a pattern id and { pinned: boolean }'));
      return;
    }
    const result = pinRule(id.data, body.data.pinned);
    if (result === 'limit') {
      res.status(409).json(apiError('lessons_pin_limit', `at most ${PINNED_MAX} rules can be pinned`));
      return;
    }
    if (result === 'not_shown') {
      res.status(404).json(apiError('lessons_no_rule', 'no such rule, or it is quiet'));
      return;
    }
    res.json({ pinned: body.data.pinned });
  });

  app.get('/api/lessons/skills', (req, res) => {
    if (!personOnly(req, res)) return;
    res.json({ skills: listLearnedSkills() });
  });

  app.put('/api/lessons/skills/:id', (req, res) => {
    if (!personOnly(req, res)) return;
    const parsed = ContentSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, 'expected { content } with the text of the skill');
    answer(res, setLearnedSkillContent(String(req.params.id), parsed.data.content));
  });

  app.post('/api/lessons/skills/:id/approve', (req, res) => {
    if (!personOnly(req, res)) return;
    const parsed = DigestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(res, 'expected { digest } with the SHA-256 of the text you read');
    answer(res, approveLearnedSkill(String(req.params.id), parsed.data.digest, req.auth!.user!.id));
  });

  app.post('/api/lessons/skills/:id/revoke', (req, res) => {
    if (!personOnly(req, res)) return;
    answer(res, revokeLearnedSkill(String(req.params.id)));
  });
}
