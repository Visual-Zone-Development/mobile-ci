# mobile-ci

The one release process for every Visual Zone mobile app (Capacitor, Android and iOS). Each app
repo has two small workflow files that call the two workflows here, so every app builds, versions
and ships the same way. Apps on it: **Landfall** (`landfall-ui`) and **PushPlay** (`pushplay`,
`apps/mobile`).

## The flow

```mermaid
flowchart LR
  work["work branch<br/>(claude/…, ccr-…, or pushed to beta)"] -->|every push| beta["Mobile beta"]
  beta --> fb["Firebase App Distribution<br/>the separate Beta app"]
  work -->|pull request, merge| main[main]
  main -->|every merge| rel["Mobile release"]
  rel --> play["Google Play<br/>internal testing"]
  rel --> tf[TestFlight]
  play -.->|promote in Play Console| prod1[Production]
  tf -.->|submit in App Store Connect| prod2[App Store]
```

| You do | What happens | Where it lands |
|---|---|---|
| Push to a `claude/…` or `ccr-…` branch (what a cloud Claude session does), or to `beta` | **Mobile beta** builds the test app | Firebase App Distribution: the separate "\<App\> Beta" app, on testers' phones in a few minutes |
| Open a pull request from any other branch | **Mobile beta** builds the test app as a check | Nowhere; the APK is kept with the run |
| Merge to `main` | **Mobile release** picks the next version, tags the commit and builds both stores | Google Play internal testing and TestFlight |
| Promote a build | By hand, in Play Console and App Store Connect | Production |

So from a phone: ask Claude for a change, install the Beta build it produces, merge the pull
request in the GitHub app, and the store builds follow. Nothing runs on a laptop.

To test a branch that isn't a `claude/…` branch: `git push origin my-branch:beta`. Reset `beta`
when it drifts: `git push --force-with-lease origin origin/main:beta`.

## Versions

- **Store builds.** The version is the newest `mobile-v<x.y.z>` tag with the patch number plus
  one (`mobile-v1.0.9` → `1.0.10`). The run tags the commit before it builds, so a version is
  never used twice. The build number on both stores is `x*1000000 + y*1000 + z`.
- **A new minor or major version.** Actions → Mobile release → *Run workflow* with the version
  (say `1.1.0`). Later merges continue from it (`1.1.1`, …).
- **Test builds.** `versionName` is `<newest store version>+<n>-beta` and `versionCode` is `n`,
  the minutes since 2026-01-01, so a newer build always installs over an older one whatever
  branch it came from. The Beta app has its own application id, so these numbers never touch
  the store app's.

## Adding an app

### 1. The two workflow files

`.github/workflows/mobile-beta.yml`:

```yaml
name: Mobile beta

on:
  push:
    branches: [beta, 'claude/**', 'ccr-**']
  pull_request:
  workflow_dispatch:
    inputs:
      distribute:
        description: 'Also send the build to the Firebase tester group'
        type: boolean
        default: false
      ios_check:
        description: 'Also compile the iOS app for the simulator'
        type: boolean
        default: false

permissions:
  contents: read

concurrency:
  group: mobile-beta-${{ github.ref }}
  cancel-in-progress: true

jobs:
  beta:
    # A claude/ccr/beta branch is already built by its push; don't build its pull request too.
    if: >-
      github.event_name != 'pull_request' ||
      !(startsWith(github.head_ref, 'claude/') || startsWith(github.head_ref, 'ccr-') || github.head_ref == 'beta')
    uses: Visual-Zone-Development/mobile-ci/.github/workflows/beta.yml@main
    with:
      slug: myapp
      web_build: npm run build:mobile
      firebase_app_id: ${{ vars.FIREBASE_BETA_APP_ID }}
      distribute: ${{ inputs.distribute || false }}
      ios_check: ${{ inputs.ios_check || false }}
    secrets: inherit
```

`.github/workflows/mobile-release.yml`:

```yaml
name: Mobile release

on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      version:
        description: 'Version to build, e.g. 1.1.0. Empty: the newest version, patch plus one'
        required: false

permissions:
  contents: write # the run tags the commit with its version

concurrency:
  group: mobile-release
  cancel-in-progress: false

jobs:
  release:
    uses: Visual-Zone-Development/mobile-ci/.github/workflows/release.yml@main
    with:
      slug: myapp
      package_name: com.example.myapp
      web_build: npm run build:mobile
      version: ${{ inputs.version || '' }}
    secrets: inherit
```

In a monorepo, add `cap_dir: apps/mobile` to both and a `paths:` filter to the `push` and
`pull_request` triggers so only changes to the app start a build.

### 2. The project contract

The workflows assume this shape; keep to it and nothing in them needs changing.

- **Capacitor**, with `android/` and `ios/` committed under `cap_dir`, Node 22, JDK 21, `npm ci`
  at the repo root.
- **`web_build`** builds the bundle `npx cap sync` copies. It may read `BUILD_ID` (for example
  `1.0.10 (1000010)` or `beta 458123.ab12cd3`) to show which build a tester has.
- **`android/app/build.gradle`** reads its signing and version from the environment:
  `ANDROID_KEYSTORE_FILE`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`,
  `ANDROID_KEY_PASSWORD`, `ANDROID_VERSION_CODE`, `ANDROID_VERSION_NAME`. Without the keystore
  variable a build signs with the debug key.
- **Two build types**: `release` (the store app) and `beta`: `initWith release`,
  `applicationIdSuffix ".beta"`, `versionNameSuffix "-beta"`, `matchingFallbacks = ['release']`,
  with the name "\<App\> Beta" and a marked icon under `android/app/src/beta/res`.
- **iOS**: `ios/App/App.xcodeproj`, scheme `App`, Swift Package Manager, automatic signing, and
  the Release configuration's bundle id equal to the store app id.
  The release archives with a development certificate that cloud signing creates on every
  run, because its private key only ever exists on that run's fresh runner; the run revokes it
  again at the end (*iOS signing* below).
  iOS builds run on GitHub's `xcode-27` image with Xcode pinned by `XCODE_VERSION` in
  `beta.yml` and `release.yml` (App Store Connect needs the iOS 27 SDK from April 2027). To move
  to a newer Xcode, change that pin in both files; the build stops if the iOS SDK is below 27.

`landfall-ui/android/app/build.gradle` and `pushplay/apps/mobile/android/app/build.gradle` are
the reference implementations.

### 3. The settings (repository → Settings → Secrets and variables → Actions)

The names are the same in every app repo.

| Name | Kind | For | What it is |
|---|---|---|---|
| `ANDROID_TEST_KEYSTORE_BASE64` | secret | beta | The test keystore, base64. Its key alias is `<slug>-test`. |
| `ANDROID_TEST_KEYSTORE_PASSWORD` | secret | beta | Its password (also the key's). |
| `FIREBASE_BETA_APP_ID` | variable | beta | The `<app id>.beta` app's id in Firebase (`1:…:android:…`). |
| `FIREBASE_SERVICE_ACCOUNT` | secret | beta | JSON key of a service account with **Firebase App Distribution Admin**. |
| `ANDROID_UPLOAD_KEYSTORE_BASE64` | secret | Play | The Play upload keystore, base64. |
| `ANDROID_UPLOAD_KEYSTORE_PASSWORD` | secret | Play | Its password. |
| `ANDROID_UPLOAD_KEY_ALIAS` | secret | Play | The upload key's alias. |
| `ANDROID_UPLOAD_KEY_PASSWORD` | secret | Play | The key's password; optional, defaults to the keystore's. |
| `PLAY_SERVICE_ACCOUNT_JSON` | secret | Play | JSON key of a service account invited in Play Console with **Release apps to testing tracks** on the app. Optional when `FIREBASE_SERVICE_ACCOUNT`'s account also holds that permission. |
| `APPLE_TEAM_ID` | secret | TestFlight | The Apple Developer team id. |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8` | secrets | TestFlight | An App Store Connect API key with the Admin role: its id, the issuer id and the `.p8` file's contents. One team key works for every app. The Admin role lets cloud signing create certificates and lets the run revoke the development certificate it created. |

A platform whose settings are missing warns and is skipped; the run still passes.

### 4. Once per app, in the consoles

1. **Firebase**: register an Android app with the package name `<app id>.beta`, press *Get
   started* on App Distribution for it, and make a tester group named `<slug>-testers`. If the
   app uses `google-services.json`, add the `.beta` client to it.
2. **Google Play**: create the app, upload the first bundle by hand (Play only accepts API
   uploads after that), and invite the upload service account.
3. **App Store Connect**: create the app record for the bundle id.
4. **A starting tag**, if versions before this process existed: tag the last released commit
   `mobile-v<x.y.z>` so the next build continues from it.

## iOS signing

Automatic (cloud) signing with the App Store Connect API key, so there is no certificate or
profile to store. Two certificates are involved:

- **Distribution**: the one "Distribution Managed" certificate, which Apple keeps and every run
  reuses. The export re-signs for the App Store with it.
- **Development**: Xcode archives with an "Apple Development: Created via API" certificate, and
  its private key only ever exists in the runner's keychain, so every run gets a **new** one.
  Apple allows a team a limited number; when they ran out on 16 November 2026, every TestFlight
  job failed with *"Your account has reached the maximum number of certificates"*.

So the TestFlight job cleans up after itself:

```mermaid
flowchart TD
  note["Note the team's certificates<br/>(ids, through the API)"] --> archive[Archive<br/>Xcode creates a new development certificate]
  archive --> upload[Upload to TestFlight]
  upload --> revoke
  archive -. failed or cancelled .-> revoke
  revoke{"Revoke this run's development certificate:<br/>new since the note?<br/>development type?<br/>serial in this runner's keychain?"}
  revoke -->|all three| gone[revoked]
  revoke -->|otherwise| kept[left alone, listed in the log]
```

- The revoke step runs even when the archive or upload failed or the run was cancelled. It
  needs the note, so if Apple's API can't be read the run stops before archiving.
- It revokes a certificate only if it is new since the note, is a development certificate, and
  its serial number is in this runner's keychain. Another app's run archiving at the same time
  has its own runner, so its certificate is left alone; Developer ID, push and distribution
  certificates are never candidates.
- If Apple refuses a revoke, the step fails with a warning naming the certificate. Revoke it at
  developer.apple.com → Certificates, Identifiers & Profiles, or the slots fill up again.
- Revoking a development certificate is harmless here: nothing shipped is signed with it, and
  the team's development profile is regenerated by the next run.
- If the team is already out of development certificates, no run can archive until some are
  revoked by hand on that page (the ones named "Created via API", type Development).

The script is written out inside `release.yml` (a reusable workflow can't read this repo's
files) and `tests/signing-certs.test.mjs` runs that exact text against a mock App Store Connect
API: `node --test tests/*.test.mjs`. The **Test** workflow runs it on every pull request.

## Building a private app from a public repo

GitHub doesn't bill a public repo's Actions minutes, and the iOS job's minutes cost ten times a
Linux one in a private repo. So an app whose source is private can be built from a public repo
of the same organization (PushPlay builds from `pushplay-releases`): the callers live in the
public repo and pass

- `source_repository`: the private repo's name, e.g. `pushplay`;
- `source_ref`: the full id of the commit to build (the caller resolves the branch once, so
  every job builds the same commit), and for the beta `source_ref_name`, the branch's name;
- `source_app_client_id`, and the secret `SOURCE_APP_PRIVATE_KEY`: a GitHub App installed on
  the private repo with read access to its contents. Each job gets a one-hour, read-only token
  from it.

What differs from an app that builds in its own repo:

- The settings in section 3 go on the **public** repo, and so do the `mobile-v…` tags: the
  version is counted there, and the App never needs to write to the source.
- A push to the public repo is only how a build was asked for, so the beta is sent to testers
  only when `distribute` is true.
- The public repo's logs and artifacts are public: Gradle and Xcode run quietly, and the APK
  or App Bundle is kept as an artifact for one day.
- The callers must never run for a pull request, or a fork could reach the settings.

## Changing the process

Change it here, not in an app repo, so every app gets it. The callers use `@main`, so a merge to
this repo's `main` takes effect on each app's next run.

To try a change before merging, point one app at the branch for one run: in that app, on a
branch, change `release.yml@main` to `release.yml@<your branch>` in its
`.github/workflows/mobile-release.yml`, push, and run *Mobile release* on that branch (Actions →
Mobile release → *Run workflow* → branch). It is a real release: it tags a version and uploads
to Play internal testing and TestFlight. Delete the app branch afterwards; nothing needs reverting
on `main`.
