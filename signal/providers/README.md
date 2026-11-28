<!-- Copyright Mor3 Inc., 2026 All Rights Reserved. -->

# Phone provider adapters

CRaM's phone system never talks to a carrier directly. Each carrier (Nextiva, Twilio,
Telnyx, …) gets one adapter file in this folder that translates between the carrier's
API and CRaM's small set of call events. To add a provider:

1. Create `providers/<name>.js` exporting a factory that returns the object below.
2. Register it in `providers/index.js`.
3. Set `SIGNAL_PROVIDER=<name>` plus the provider's keys in `.env`.

## The adapter object

| Member | Required | What it does |
|---|---|---|
| `name` | yes | Short id, matches `SIGNAL_PROVIDER` and the webhook path `/hooks/signal/<name>` |
| `label` | yes | Human-readable name shown in the phone app |
| `capabilities` | yes | `{ outbound, inbound, recording, transcription, aiFrontDesk }` booleans |
| `init(core)` | yes | Receives the core API (below). Called once at startup |
| `placeCall({ callId, to, from, user })` | if outbound | Starts an outbound call. Returns `{ providerCallId }`. Include `callId` in any callback metadata so early webhooks can be matched |
| `answer({ call, user })` | if inbound | Connects a ringing inbound call to the team member who clicked Answer |
| `hangup({ call })` | yes | Ends a call |
| `sendDigits({ call, digits })` | optional | Sends keypad tones (menus, extensions) |
| `handleWebhook(req, res)` | if the carrier pushes events | **Must verify the carrier's signature** using `req.rawBody` (a Buffer), call `core.event(...)` for what happened, and send the carrier's expected response |
| `clientConfig(user)` | optional | Extra settings for the browser, e.g. a short-lived softphone token |
| `shutdown()` | optional | Clean up timers or sockets |

## The core API (`init(core)`)

- `core.event(evt)`: report something that happened to a call. Returns a routing
  decision for `call.started`.
- `core.config`: `{ fromNumber, publicUrl, aiFrontDesk, aiTransferTo, ringTimeout }`.
- `core.findCall({ callId, providerCallId })`: look up a stored call.

## Events

Every event has `type` and `providerCallId` (or `callId` for calls CRaM started).

| type | Extra fields | Meaning |
|---|---|---|
| `call.started` | `direction`, `from`, `to`, `userId?` | A new call exists. For inbound calls the return value is `{ action: 'ai' \| 'ring', transferTo? }`: send the caller to the AI front desk first, or ring the team |
| `call.ringing` | | Ringing the team (shows the incoming-call popup) |
| `call.answered` | `userId?` | Connected. `userId` = the team member, when known |
| `call.ai_summary` | `summary`, `resolved` | The AI front desk finished with the caller. `resolved: false` means it is handing the caller to a person |
| `call.voicemail` | `url?`, `transcript?`, `duration?` | Caller left a voicemail |
| `call.recording` | `url` | A call recording is ready |
| `call.transcript` | `transcript` | A transcript is ready (may arrive after the call ends) |
| `call.ended` | `reason?` (`completed`, `busy`, `no-answer`, `failed`, `canceled`) | The call is over |

## Included adapters

| Name | Status | Notes |
|---|---|---|
| `simulator` | Default | No real calls. Admins can fake incoming calls from the Phone page |
| `twilio` | **In use.** Built and tested against Twilio's official library and simulated webhooks; awaiting a live account | Team members talk through the browser (Twilio Voice JS SDK). Inbound calls ring every online, free team member's browser at once (up to 10); the first to click Answer gets it. No answer, or nobody online → voicemail with transcript. Webhooks must carry a valid Twilio signature |
| `sinch` | Built, tested against Sinch's published signing examples and simulated callbacks; awaiting a live account | Team members talk through the browser (Sinch In-app Calling SDK). Inbound callers wait in a private ringing conference until someone clicks Answer. Our REST calls use Basic auth; incoming callbacks must carry a valid Sinch signature |

### Twilio setup

Replace `crm.example.com` with your CRaM address.

1. **Buy a number:** Console → Phone Numbers → Buy a number (Voice capable).
2. **API key:** Console → Account → API keys & tokens → Create API key (Standard). Copy the
   SID and Secret (the secret is shown once).
3. **TwiML App** (for calls from the browser): Console → Voice → TwiML → TwiML Apps → Create.
   - Voice Request URL: `https://crm.example.com/hooks/signal/twilio?step=voice` (HTTP POST)
   - Status Callback URL: `https://crm.example.com/hooks/signal/twilio?step=status`
4. **Your number** (for calls from customers): Phone Numbers → Active numbers → your number → Voice:
   - A call comes in: Webhook `https://crm.example.com/hooks/signal/twilio?step=voice` (HTTP POST)
   - Call status changes: `https://crm.example.com/hooks/signal/twilio?step=status`
5. In `.env`: `SIGNAL_PROVIDER=twilio`, the five `TWILIO_*` values, `SIGNAL_FROM_NUMBER`
   (your Twilio number) and `SIGNAL_PUBLIC_URL=https://crm.example.com`. Restart CRaM.
6. **Cloudflare Access:** add a **Bypass** rule for `/hooks/signal/*` (Twilio can't sign in;
   the adapter checks Twilio's signature instead).

Trial accounts can only call verified numbers and play a trial notice; upgrade before going live.

### Sinch setup

1. Sinch dashboard → Voice → create an app → copy the **Application Key** and **Secret** into `.env`.
2. Rent a voice number and **assign it to the app**. Put it in `SIGNAL_FROM_NUMBER`.
3. In the app's settings, set the **callback URL** to `https://<your domain>/hooks/signal/sinch`.
4. Set `SIGNAL_PROVIDER=sinch` and `SIGNAL_PUBLIC_URL`, restart CRaM.
5. Cloudflare Access: add a **Bypass** rule for `/hooks/signal/*` (Sinch can't sign in; the
   adapter checks Sinch's signature instead).

Not yet supported with Sinch: voicemail recording (needs a storage bucket, e.g. Cloudflare R2;
until then unanswered callers hear `SINCH_MISSED_MESSAGE` and appear as **Missed**).

## External AI front desks (e.g. Nextiva XBert)

Two set-ups are supported without code changes in CRaM:

- **The AI vendor owns the number** (e.g. Nextiva with XBert): the vendor's adapter reports
  `call.started` → `call.ai_summary` → `call.ringing`/`call.ended` as its API allows.
- **Our carrier owns the number, AI vendor answers first**: set `SIGNAL_AI_FRONT_DESK=on`
  and `SIGNAL_AI_TRANSFER_TO` to the AI's phone number or SIP address. The adapter
  transfers the caller there on `call.started`, and posts the AI's summary as `call.ai_summary`.
