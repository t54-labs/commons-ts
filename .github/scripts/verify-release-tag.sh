#!/usr/bin/env bash

set -euo pipefail

: "${GH_TOKEN:?GH_TOKEN is required}"
: "${GITHUB_REF_NAME:?GITHUB_REF_NAME is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_SHA:?GITHUB_SHA is required}"
: "${RELEASE_CANDIDATE_MANIFEST:?RELEASE_CANDIDATE_MANIFEST is required}"

if [[ ! "$GITHUB_REF_NAME" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  printf 'Release tags must use stable vMAJOR.MINOR.PATCH syntax: %s\n' \
    "$GITHUB_REF_NAME" >&2
  exit 1
fi

candidate_values="$(CANDIDATE_MANIFEST="$RELEASE_CANDIDATE_MANIFEST" \
  EXPECTED_COMMIT="$GITHUB_SHA" \
  EXPECTED_TAG="$GITHUB_REF_NAME" \
  node --input-type=module --eval '
    import {readFileSync} from "node:fs";
    const manifest = JSON.parse(readFileSync(process.env.CANDIDATE_MANIFEST, "utf8"));
    const release = manifest.release;
    if (
      manifest.source?.commit !== process.env.EXPECTED_COMMIT ||
      release?.tag !== process.env.EXPECTED_TAG ||
      !/^[a-f0-9]{40,64}$/.test(release?.tag_object_sha ?? "")
    ) {
      throw new Error("candidate release identity does not match the workflow event");
    }
    process.stdout.write(`${release.tag}\t${release.tag_object_sha}`);
  ')"
IFS=$'\t' read -r expected_tag expected_tag_object_sha <<< "$candidate_values"
readonly expected_tag expected_tag_object_sha

local_tag_object_sha="$(git rev-parse "refs/tags/${expected_tag}")"
readonly local_tag_object_sha
if [[ "$local_tag_object_sha" != "$expected_tag_object_sha" ]]; then
  printf 'Checked-out tag object differs from the release candidate.\n' >&2
  exit 1
fi
if [[ "$(git cat-file -t "$expected_tag_object_sha")" != "tag" ]]; then
  printf 'Release tag object is not an annotated tag.\n' >&2
  exit 1
fi
if [[ "$(git rev-parse "${expected_tag}^{commit}")" != "$GITHUB_SHA" ]]; then
  printf 'Release tag does not resolve to the workflow commit.\n' >&2
  exit 1
fi

remote_tag_object_sha="$(
  gh api "repos/${GITHUB_REPOSITORY}/git/ref/tags/${expected_tag}" --jq '.object.sha'
)"
readonly remote_tag_object_sha
if [[ "$remote_tag_object_sha" != "$expected_tag_object_sha" ]]; then
  printf 'Remote release tag moved after candidate verification.\n' >&2
  exit 1
fi

tag_target_type="$(
  gh api "repos/${GITHUB_REPOSITORY}/git/tags/${expected_tag_object_sha}" --jq '.object.type'
)"
tag_target_sha="$(
  gh api "repos/${GITHUB_REPOSITORY}/git/tags/${expected_tag_object_sha}" --jq '.object.sha'
)"
tag_verified="$(
  gh api "repos/${GITHUB_REPOSITORY}/git/tags/${expected_tag_object_sha}" --jq '.verification.verified'
)"
readonly tag_target_type tag_target_sha tag_verified
if [[ "$tag_target_type" != "commit" || "$tag_target_sha" != "$GITHUB_SHA" ]]; then
  printf 'Remote release tag target differs from the workflow commit.\n' >&2
  exit 1
fi
if [[ "$tag_verified" != "true" ]]; then
  printf 'GitHub did not verify the release tag signature.\n' >&2
  exit 1
fi

printf 'Verified immutable signed tag %s (%s) at %s.\n' \
  "$expected_tag" "$expected_tag_object_sha" "$GITHUB_SHA"
