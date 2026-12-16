# Accounts — Meraki by Saima (Admin App)

Which account each service uses for this project. Check this before running any command that
links, deploys, provisions or changes settings.

| Service | Account | How to use it |
|---|---|---|
| GitHub | `sharimsohail1-lab` | Repo: `github.com/sharimsohail1-lab/meraki-by-sam`. This is the machine's default `gh`/git login. |
| Vercel | `sharimsohail1-lab`, team **Meraki by Sam** (`meraki-by-sam`) | Use the default `vercel` login, with no `--global-config` flag. |

## Vercel rules
- Never pass `--global-config ~/.config/vercel-relay959` here. That login is the **Relay**
  account (`sohailsharim959-8775`) and can't see the Meraki team.
- Deploys, env vars and previews belong to the `meraki-by-sam` team.
