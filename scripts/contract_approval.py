"""Read the label decision for the exact PR merged to main."""
import json
import os
import subprocess
import sys
from datetime import datetime

LABEL = 'engine-contract-breaking-approved'


def approved_on_push(get, repo, sha):
    merged = [pr for pr in get(f'commits/{sha}/pulls')
              if pr['merge_commit_sha'] == sha and pr['merged_at'] and pr['base']['ref'] == 'main'
              and pr['base']['repo']['full_name'] == repo]
    if len(merged) != 1:
        raise ValueError('expected exactly one merged PR for main commit ' + sha)
    pr = merged[0]
    events = get(f"issues/{pr['number']}/timeline")
    if not any(label['name'] == LABEL for label in pr['labels']):
        return False
    decisions = [e for e in events if e.get('event') in ('labeled', 'unlabeled')
                 and e.get('label', {}).get('name') == LABEL]
    latest = decisions[-1] if decisions else {}
    if (latest.get('event') != 'labeled' or not (latest.get('actor') or {}).get('login')
            or datetime.fromisoformat(latest['created_at'].replace('Z', '+00:00'))
            > datetime.fromisoformat(pr['merged_at'].replace('Z', '+00:00'))):
        raise ValueError(f"missing pre-merge breaking approval record for PR #{pr['number']}")
    return True


def main():
    repo = os.environ['GITHUB_REPOSITORY']
    def get(path):
        raw = subprocess.check_output(['gh', 'api', '--paginate', '--slurp', f'repos/{repo}/{path}?per_page=100'])
        pages = json.loads(raw)
        if not isinstance(pages, list) or not pages or not all(isinstance(p, list) for p in pages):
            raise ValueError('incomplete API response for ' + path)
        return [item for page in pages for item in page]

    approved = approved_on_push(get, repo, os.environ['GITHUB_SHA'])
    if approved:
        # A single PR label covers only its merge diff, even for a batched main push.
        parent = subprocess.check_output(['git', 'rev-parse', os.environ['GITHUB_SHA'] + '^1'], text=True).strip()
        if parent != os.environ['BASE_SHA']:
            raise ValueError('approved merge does not cover the full push range')
    print('true' if approved else 'false')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, subprocess.CalledProcessError) as exc:
        sys.exit('Cannot resolve merged PR breaking approval: ' + str(exc))
