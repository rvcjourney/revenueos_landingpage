# Local testing with the full UI (Docker)

Runs the real dashboard — sign up, New Project, live build progress, preview,
"make changes" — on your own machine. You need Docker Desktop and an AI key
(OpenAI works).

| Piece | Where |
|---|---|
| UI (React/Vite) | Docker, http://localhost:5173 |
| API server | Docker, http://localhost:3001 |
| Login + database | **RevenueOSDatabase** (cloud Supabase, `kiythcbtgvvkxdxwdmok`), `landingpage_*` tables |

What does **not** work in local mode: **Publish** (GitHub + deploy to
`<slug>.forgegrowth.agency`), custom domains, PSEO, credits, Google sign-in.
A build stops at "Ready to preview" and the preview shows the generated site.

## One-time setup

1. `.env.docker` (git-ignored) starts as a copy of `.env.docker.example`.
2. Fill in:
   - `OPENAI_API_KEY`
   - `SUPABASE_KEY` = the **service_role / secret** key of RevenueOSDatabase
     (Supabase dashboard → Project Settings → API Keys). Server-side only —
     never put it in a `VITE_*` variable.
   - `VITE_SUPABASE_ANON_KEY` = the project's **anon** key (public).
3. The tables already exist. If `supabase/schema.sql` changes, re-run the whole
   file in the Supabase SQL editor — it is idempotent.

## Every time

```powershell
docker compose --profile app up --build    # Ctrl+C to stop
```

Open http://localhost:5173, sign up, then create a project.
Stop: `Ctrl+C`, then `docker compose --profile app down`.

## Notes

- **Logins are shared** with every other product in RevenueOSDatabase (one
  `auth.users`). Project data stays separate: the server filters every query
  by the signed-in user.
- If sign-up says to confirm your email, that project has email confirmation
  on — confirm via the email, or create the user in the Supabase dashboard.
- Generated sites are written to `server/gen/runs/<projectId>/` on your disk.
- Build progress and errors show in the `server` container's log.
- With `gpt-4o-mini`, long pages can be cut off (16k output limit). Switch to
  `OPENAI_MODEL=gpt-4.1-mini` + `OPENAI_MAX_OUTPUT_TOKENS=32768` if so.
