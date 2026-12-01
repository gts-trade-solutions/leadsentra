# Meta App Review — getting Instagram working for customers

This is the checklist and submission copy for taking the Meta app from
Development mode to a state where any customer can connect Facebook and post
to Instagram.

Nothing here is a code change. The code side is done; this is the Meta
dashboard side, and it is the only remaining reason customers see **"App not
active"**.

---

## Why customers see "App not active"

A Meta app starts in **Development mode**. In that mode only people with a role
on the app — admin, developer or tester — can complete a login. Everyone else
is stopped at Meta's own dialog before they ever reach LeadSentra, and is shown
"App not active. This app is not accessible right now and the app developer is
aware of the issue."

This is why the problem looked like "some clients": whoever is an admin of the
app connects fine and sees nothing wrong.

There are **two independent gates**, and both must be open:

| Gate | What it controls | Where |
|---|---|---|
| App Mode = Live | Whether non-role users can log in at all | App dashboard, top bar |
| Advanced Access on each permission | Whether non-role users can grant the Instagram permissions | App Review → Permissions and Features |

Switching to Live is **not** sufficient on its own. A permission on *Standard*
Access works only for users with a role on the app, Live or not.

---

## Step 1 — Fill in Settings → Basic

Meta will not let the App Mode toggle move to Live until these exist:

- [ ] **Privacy Policy URL** — must be a live, public page
- [ ] **User Data Deletion** — either a callback URL or instructions URL
- [ ] **App Icon** — 1024×1024 PNG
- [ ] **Category** — "Business and Pages" is the fitting one
- [ ] **App Domains** — the domain serving LeadSentra
- [ ] **Business Account** — link the app to a verified Business portfolio

`/api/social/facebook/diagnostics` (admin only) reports whether the privacy
policy URL is set, since that one is readable over the API.

## Step 2 — Business Verification

Advanced Access for the Page and Instagram permissions requires a verified
business. In Meta Business Suite → Business Settings → Business Info → Start
Verification. Expect to supply:

- Legal business name, address and phone number as they appear on official
  documents
- A business document (certificate of incorporation, GST registration, utility
  bill) matching that name and address exactly
- Domain verification for the LeadSentra domain

This is usually the long pole — allow for several business days, and for one
rejection over a name or address mismatch.

## Step 3 — Switch App Mode to Live

Once Step 1 is complete, flip the toggle. This alone clears "App not active"
for users granting only basic permissions.

## Step 4 — Request Advanced Access

App Review → Permissions and Features. Request Advanced Access for each of:

| Permission | Why LeadSentra needs it |
|---|---|
| `pages_show_list` | List the Pages the user manages, so they can choose which to post from |
| `pages_read_engagement` | Read the selected Page's name and confirm the connection is valid |
| `instagram_basic` | Find the Instagram Business account linked to the chosen Page |
| `instagram_business_content_publish` | Publish the user's composed post to their Instagram account |
| `business_management` | Resolve Pages owned through a Business portfolio rather than personally |

Each needs a written justification and a screencast. Copy below.

---

## Submission copy

### What does your app do?

> LeadSentra is a B2B sales and marketing platform. Among other features it
> provides a multi-channel composer: the user writes one post, attaches an
> image, and publishes it to the social accounts they have connected —
> LinkedIn, Facebook, Instagram, Telegram, WhatsApp or Medium — without
> re-entering it for each.
>
> Users connect their own Facebook account, choose which of their own Pages to
> publish from, and post to the Instagram Business account linked to that Page.
> LeadSentra posts only content the user has written and only to accounts they
> own and have explicitly connected. We never post without an explicit action
> by the user.

### Per-permission justification

**`pages_show_list`**

> After a user connects their Facebook account, LeadSentra shows a Page picker
> so they can choose which of their own Pages to publish from. We call
> `GET /me/accounts` to populate that picker with the Page id and name. Without
> this permission we cannot show the user their own Pages and they cannot
> choose a publishing destination.

**`pages_read_engagement`**

> We read the selected Page's id and name to display "Posting from Page: X" in
> the composer, and to verify the stored Page access token is still valid
> before a post is attempted, so the user is told their connection has expired
> rather than seeing a post fail. We do not read insights or engagement
> metrics.

**`instagram_basic`**

> Instagram publishing runs through the Instagram Business account linked to a
> Facebook Page. We read `instagram_business_account` on the user's Pages to
> discover that link, so we can tell the user whether the Page they selected
> can post to Instagram, and which of their Pages can. Without it we cannot
> determine the Instagram user id required to publish.

**`instagram_business_content_publish`**

> This is the core of the feature. When the user presses Post, we call
> `POST /{ig-user-id}/media` with the caption and image they composed, poll the
> resulting container until it reports FINISHED, and then call
> `POST /{ig-user-id}/media_publish` to publish it. Content is published only
> to the user's own Instagram Business account, only on an explicit press of
> the Post button, and only with content the user composed in our editor.

**`business_management`**

> Many of our users' Pages are owned by a Business portfolio rather than by the
> individual, and are not returned with usable tokens without this permission.
> We use it solely to resolve the Pages and linked Instagram accounts the user
> already administers. We do not create, modify or manage business assets.

### Screencast

Meta requires a video showing a user who is **not** an admin of the app
completing the whole flow. Record, with narration or captions:

1. Log in to LeadSentra as an ordinary customer account
2. Navigate to Multi-channel
3. Press Connect on Facebook, showing the Meta permission dialog and the
   permissions being granted
4. Return to LeadSentra, showing the Page picker and the Page being selected
5. Show "(IG linked)" against the Page, and the Instagram channel going green
6. Compose a post, attach an image
7. Press Post, and show the post appearing on the real Instagram account

Common rejection causes, worth avoiding up front:

- Recording as an app admin — reviewers check, and this is the most frequent
  rejection
- Skipping the permission dialog, or cutting away before it is accepted
- Not showing the published result on Instagram itself
- A test account with no profile picture or posts, which reads as fake

### Data handling

> Access tokens are stored encrypted at rest in our database, scoped to the
> user who authorised them, and are used only to carry out actions that user
> initiates. Users can disconnect at any time from the Multi-channel screen,
> which deletes the stored tokens. We do not sell data, and we do not share
> Meta data with third parties.

Check the final sentence against what LeadSentra actually does before
submitting — a false statement here is a serious problem, not a formality.

---

## While review is pending

Add affected customers as **Testers**: App dashboard → App Roles → Roles → Add
People → Tester. They receive an invitation which they must accept at
`developers.facebook.com/requests`. Once accepted they can connect immediately,
even in Development mode.

This is a stopgap for a handful of named people. It does not scale and is not a
substitute for review.

---

## Verifying it worked

As an admin, `GET /api/social/facebook/diagnostics` reports:

- whether the app credentials are present
- whether the Graph API version in use is still served by Meta
- whether a privacy policy URL is on file
- which of the five required permissions the connected account actually holds
- whether any Page has an Instagram Business account linked
- whether uploaded images are publicly readable, which Instagram requires

Meta exposes no API for an app's Development/Live mode, so that one cannot be
checked automatically. The real test is a customer who has no role on the app
connecting successfully.
