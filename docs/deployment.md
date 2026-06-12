# Deployment Rule

Production deploys must go through GitHub Actions.

- Pull requests and pushes run install, TypeScript, Fly config validation, and Docker build checks.
- Pushes to `main` deploy to Fly only after those checks pass.
- The deploy command uses `--ha=false` because this Telegram bot keeps in-memory session state and should run as one webhook receiver.
- Fly stays configured with one warm machine in `fly.toml` so Telegram webhooks do not depend on cold starts.
- Do not deploy from a local machine except for emergency recovery. If you do, immediately commit the repo change that made it necessary and let CI/CD redeploy the same revision.

## Required GitHub Secret

Add this repository secret in GitHub:

```text
FLY_API_TOKEN
```

Create it with a Fly deploy token:

```bash
flyctl tokens create deploy -a celo-fx-agent -x 999999h
```

Copy the full token value into GitHub at:

```text
Settings -> Secrets and variables -> Actions -> New repository secret
```

Runtime secrets such as `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY`, and `WEBHOOK_SECRET` stay in Fly secrets, not in GitHub workflow files or committed env files.
