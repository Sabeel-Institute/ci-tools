// A commit's workflow runs, found without trusting GitHub's run listings.
//
// A listing filtered by commit, status or event (`gh run list --commit`,
// `actions/workflows/<file>/runs?head_sha=…&status=…`) can trail the runs by
// minutes: 6 to more than 18 on 2026-12-02 (#60), which refused commits whose
// runs had passed. A commit's check runs are written as its jobs are queued,
// and each one's details_url names its workflow run; the unfiltered head_sha
// listing is asked too. Every run found is then read by id, which does not lag.

/**
 * The runs of `workflow` (its file name, as `android.yml`) on commit `sha`,
 * each as `GET repos/<repository>/actions/runs/<id>` gives it, newest first.
 * `api` takes an API path and returns the parsed answer.
 */
export function commitRuns(api, repository, sha, workflow) {
  const ids = new Set();
  for (const check of api(`repos/${repository}/commits/${sha}/check-runs?per_page=100`).check_runs) {
    const id = /\/actions\/runs\/(\d+)(\/|$)/.exec(check.details_url ?? '')?.[1];
    if (check.app?.slug === 'github-actions' && id) ids.add(Number(id));
  }
  for (const listed of api(`repos/${repository}/actions/runs?head_sha=${sha}&per_page=100`).workflow_runs) ids.add(listed.id);
  return [...ids]
    .map((id) => api(`repos/${repository}/actions/runs/${id}`))
    .filter((found) => found.head_sha === sha && found.path === `.github/workflows/${workflow}`)
    .sort((a, b) => b.id - a.id);
}

/** What an error says when no run turned up: the listing may be behind, so look before starting another. */
export const LISTING_LAG = "GitHub can take many minutes to list a run: look in the repository's Actions tab before starting another";
