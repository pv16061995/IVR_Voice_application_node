# Voice OBD Logic Provider

A production-grade, stateless Voice OBD (Outbound/Inbound) logic provider built with Node.js, Express, MySQL, and Redis.

## Features

- **Campaign Orchestration**: Automatically picks active campaigns and schedules calls.
- **Dynamic Flow Engine**: Executes IVR flows defined in JSON (Play, Collect, Branching).
- **Atomic Billing**: Precise pulse-based wallet deduction using Redis Lua scripts (race-condition safe).
- **Outbound & Inbound**: Handles both predictive dialing and incoming calls via DID mapping.
- **Stateless Architecture**: Scales horizontally; all state is managed in Redis.
- **XML-Based**: Communicates with the dialer/gateway via standard XML responses.

## Prerequisites

- **Node.js**: v24.13.0 or higher
- **MySQL**: Authoritative database for Campaigns, Contacts, and CDRs.
- **Redis**: Runtime state management and high-performance wallet.

## Installation

1.  **Clone the repository**:
    ```bash
    git clone <repository_url>
    cd blazing-horizon
    ```

2.  **Install dependencies**:
    ```bash
    npm install
    ```

3.  **Configure Environment**:
    Create a `.env` file in the root directory:
    ```env
    PORT=3000
    LOG_LEVEL=info

    # Redis
    REDIS_HOST=127.0.0.1
    REDIS_PORT=6379

    # Database
    DB_HOST=localhost
    DB_USER=root
    DB_PASSWORD=password
    DB_NAME=voice_obd

    # Gateway
    SIP_GW=1.1.1.1
    ```

## Database Setup

The system relies on the `VC` database schemas. Ensure the following tables exist:
- `VC_Campaign_details`
- `VC_Campaign_schedule`
- `Dialing`
- `VC_CDR`

> **Note**: The application includes a seed script `scripts/seed.js` to populate test data safely.

## Running the Application

### Development / Production
Start the server and the campaign scheduler:

```bash
npm start
```
The server listens on port `3000` by default.

## API Endpoints

### Dialer Webhook
- **URL**: `POST /dialer/event`
- **Content-Type**: `application/xml` or `text/xml`
- **Actions handled**:
    - `dial` (Outbound trigger intent)
    - `dialled` (Ack)
    - `incoming` (Inbound Start)
    - `answer` / `connected` (Start Billing & Flow)
    - `dtmf` (Flow Interaction)
    - `hangup` (End Session & CDR)

## Inbound Calls

To handle inbound calls:
1.  Configure the `Extension` column in `VC_Campaign_details` with your DID (e.g., `18005551234`).
2.  Send an XML event with `action="incoming"` and `dest="18005551234"`.
3.  The system will lookup the campaign, deduce the user hash, and execute the assigned Flow.

## Testing & Verification

Run the simulation suite to verify the full call lifecycle:

```bash
# 1. Populate test data (Upsert CAMP_1)
node scripts/seed.js

# 2. Run simulation
node test/simulate.js
```

## Architecture

- **MySQL**: Source of truth (Campaigns, RuleSets, Finished CDRs).
- **Redis (Namespace Separation)**:
    - **DB 0**: Wallets (`userHash`) directly accessed by Lua deduction.
    - **DB 1**: Volatile Live State (`transId`). Hash map tracking session values.
    - **DB 2**: Cached Gateway Flow Configurations (`transId`).
    - **DB 3**: Active Connection Mapping (`campaignId`), used by scheduler to rate limit connections safely.
- **Worker (Scheduler)**: Polls `VC_Campaign_schedule` and repopulates `Dialing` table for the dialer to consume via outbound TCP streams.
- **TCP Server**: Responds synchronously over socket streams matching custom XML packet actions.

## License
ISC
# IVR_Voice_application_node
# IVR_Voice_application_node
