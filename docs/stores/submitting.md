# Submitting a Sabeel app to a store

The shared answers, the review notes, the checklists and the shared accounts.
The decisions behind them are numbered in [decisions.md](decisions.md); each
app's own fields and answers are in its `docs/STORE-RELEASE.md`.

## How we answer the questionnaires

Each app's `docs/STORE-RELEASE.md` records the final answers; these are the
shared ones.

**Apple App Privacy:** data linked to the user, none used for tracking: contact
info (name, email), user content (the app's own content), identifiers (user
id), diagnostics (crash data). Add photos or files where the app takes
attachments, and audio/video for the LMS's recordings.

**Apple age rating:** user-generated content Yes, messaging and chat Yes where
the app has comments or feedback, social media No (no feed), advertising No.
Keep the rating Apple calculates (expected 4+). The institute's rules state no
minimum age; a minimum age in an app's terms would oblige an override to it.

**Play Data safety:** account creation **No** (true by decision 1), so the
deletion questions fall away. Data collected matches the privacy policy;
encrypted in transit; deletion by request.

**Play content rating (IARC):** answer the user-interaction question Yes; it
adds an "Users Interact" notice, not a higher age.

**Play target audience:** 18 and over only. No ads.

**Play App access:** the review account and its password, with a sentence on
where to sign in with it ("Sign in with email" in Kanban and the Time Tracker,
the Students form in the LMS).

## Review notes

Paste into App Store Connect's App Review Information notes (and, adapted, into
Play's App access instructions):

```text
This app is for the staff [and students] of Sabeel Institute, a nonprofit
adult-education institute. Accounts are provisioned by the institute through
its web application; the app refuses any identity that does not already have
an account, and no account is created from the app. Guideline 5.1.1(v) is
therefore not engaged.

Staff sign in with the institute's Google Workspace accounts (the
education/enterprise exemption under Guideline 4.8). [LMS: Students sign in
with first-party email and password accounts that staff create.]

For review, use ["Sign in with email" | the Students form] with the account
below. It is an ordinary
[member | student] account made by an administrator. [App-specific: what it
can see and do.] Staff and administrator roles are granted only to the
institute's own Workspace accounts.
Email: apps-reviewer@oursabeel.com   Password: <from the vault>

All content is visible only to members an administrator has added to the
same [class | board | team]. Nothing is public, searchable or discoverable,
and users cannot contact strangers. Guideline 1.2:
- Terms: every user accepts the institute's rules, which prohibit
  objectionable content and abusive users, before they can post.
- Reporting: More > Report a problem. The report goes to the institute's
  administrators, who act on it within 24 hours by removing the content and
  disabling the author's account.
- Blocking abusive users from the service: administrators disable the
  account, which signs it out and stops it signing in. Blocking between
  members is not offered because the app carries required [coursework | work]:
  [a student who blocked a teacher would stop receiving assignments].
- Contact: [support URL] (the privacy policy, linked on the sign-in screen,
  gives the same address).

Account deletion is requested by email; the privacy policy (linked on the
sign-in screen) states the address, the process and what is retained.
```

## Submitting

**iPhone (App Store Connect), once per app:** the app's TestFlight build
checked on a phone first, then the review account's rules acceptance cleared
([decision 3](decisions.md)); App Privacy; age rating; description, keywords,
category, support URL and privacy policy URL; screenshots at the required
sizes (1320 × 2868 and 1206 × 2622: Apple's page names each as required in
a different place), PNG with no alpha channel, showing the app in use, never
the sign-in screen (2.3.3); App Review Information (contact, sign-in required,
the review account, the notes above, a video of the staff screens a reviewer
cannot reach); manual release. Then the Account Holder files the unlisted
request.

App Privacy, the EU Digital Services Act status, availability on Mac and
Vision Pro, and the unlisted request exist only in the App Store Connect web
console. Everything else has an App Store Connect API resource, which the
API key in the owner's vault reaches.

**Android (Play Console), before production:** App content (privacy policy
URL, App access, ads, content rating, target audience, Data safety); the store
listing (short and full description, icon, feature graphic, phone
screenshots, category, contact email); then a production release, which Play
reviews in up to seven days and cannot stage the first time.

Phone screenshots: a long side at most twice the short one, so 1080 × 1920,
not a 20:9 phone's 1080 × 2400. A media-playback foreground service needs a
declaration with a link to a video of a user starting playback. App content,
store settings (category, tags), countries and permission declarations exist
only in Play Console; the listing, graphics, contact details, Data safety and
releases have Play Developer API resources, which the publishing service
account reaches once Play Console gives it "Manage store presence" and
"Release to production" for that app. Each app's `docs/STORE-RELEASE.md`
carries every field and its answer.

## Shared accounts and assets

| What | Detail |
|---|---|
| Apple Developer | Organization account "Sabeel Institute", team `XRKWA4QRN9`. Account Holder: the owner |
| App Store Connect | LMS app 6823374038 (SKU `sabeel-lms`), Kanban 6801011482, Time Tracker 6823429437. Staff testers are App Store Connect users with the Developer role |
| Apple Distribution certificate | One, shared by the three apps' GitHub builds, expires **2027-10-16**; one App Store profile per app. Renewal: each app's `docs/IOS-BUILD.md` |
| App Store Connect API key | Admin role; builds, signs and uploads without a person signing in. Held in the owner's vault |
| Apple push key | One key (`X5R8FL94BC`) for every app of the team, the `APNS_KEY` secret in each Firebase project |
| Google Play | Organisation developer account. Publishing service account `sabeel-play-publisher@sabeel-institute-kanban.iam.gserviceaccount.com`, given "Release apps to testing tracks" per app, and "Release to production" for the LMS; another app's production release needs that permission first (or is promoted in the console) |
| Play testers | The email list "Sabeel staff", account-wide, ticked per app |
| Reviewer address | `apps-reviewer@oursabeel.com`: the reviewers' login inside each app; in Workspace a **group** (so the address receives mail, such as a set-password link) and never a user, so nobody can sign in to Google as it |
| Privacy address | `privacy@oursabeel.com`, a group anyone may email; the owner its only member (decided 2026-10-16) |
| Reports address | `apps-reports@oursabeel.com`, a group; "Report a problem" emails land here; the owner its only member |
| Sender | `apps-noreply@oursabeel.com` ("Sabeel Apps No Reply"), a Workspace user nobody signs in to. Each app's server sends as it through domain-wide delegation, scope `gmail.send` only, with no password or key: service accounts `report-mailer@<project>.iam.gserviceaccount.com` in `oursabeel-lms`, `sabeel-institute-kanban` and `sabeel-institute-time-tracker`, each authorised in the Admin console's Domain-wide delegation. Each project has the Gmail API on, and whatever sends (the app's function) needs `roles/iam.serviceAccountTokenCreator` on its project's `report-mailer` to sign the delegation token. Proved 2026-10-16: each sent a test to `apps-reports@` |

Secrets (keystores, keys, the reviewer's password) live in the owner's vault,
never in a repository.
