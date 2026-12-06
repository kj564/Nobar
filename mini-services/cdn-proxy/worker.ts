import { handleRequest } from "./index";

export default {
  // env carries Worker secrets (wrangler secret put), e.g. OPENSUBTITLES_*.
  fetch: (req: Request, env: any) => handleRequest(req, env),
};
