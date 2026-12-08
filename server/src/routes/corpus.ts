import { Router } from 'express';
import type { Corpus } from '../corpus/service.js';

/** Counts, dates and errors only. No key needed, because no entry text is returned. */
export function corpusRouter(corpus: Corpus): Router {
  const router = Router();
  router.get('/corpus/status', (_req, res) => {
    res.json(corpus.status());
  });
  return router;
}
