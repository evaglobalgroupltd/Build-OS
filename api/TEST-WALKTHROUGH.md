# A walkthrough for testing Build OS

For the test copy only (see `TESTING-MODES.md`). It follows one project from first payment to final withdrawal, and
then tries the other features. Each step says who to sign in as.

## 0. Get set up

1. Sign in as the **admin**. Open **Users → Settings**.
2. Press **Create demo data**. It shows four demo accounts and one shared password. Write them down.
3. To switch person, sign out and sign in as someone else. Using two browsers (or a private window) at once is easiest.

## 1. Money in (client)

- **Client:** open the **Wallet**, press **Add money**, then **Simulate payment**. The wallet now has money.
- **Client:** open **Demo Duplex, Lekki** and **put money into its escrow** (escrow means held safely until work is approved).

## 2. A milestone, start to finish

1. **Contractor:** open the project, **Start** the Foundation milestone, add evidence (a note, or a photo), then **Submit**.
2. **Project manager:** check the evidence, mark it verified, then **Verify** the milestone.
3. **Client:** **Approve and pay**. Look at the escrow figures.
4. **Contractor:** the wallet now holds the payment, less the platform fee. Notice the bell and the notification.

Try to break it (each of these should be refused): the contractor approving their own milestone; the client skipping the
project manager's check; approving the same milestone twice.

## 3. Withdraw (contractor, then admin)

- **Contractor:** **Withdraw** some money from the wallet.
- **Admin:** **Wallet/Escrow → withdrawals**: mark it paid (or failed, which returns the money).

## 4. A dispute

- **Contractor or client:** on a submitted milestone, **Raise a dispute**. The milestone freezes.
- Everyone can add messages. **Admin:** **Decide this dispute** (pay, refund, split, or dismiss) and check the money moved.

## 5. Bidding

- **Contractor:** **Bids → Open for bids → Demo Bungalow, Abuja**, send a bid.
- **Client:** **Bids**, compare, shortlist, **Award**. The winner becomes the project's contractor.

## 6. Materials

- **Supplier:** **Quotation Requests**, open the cement request, send a quote.
- **Client:** open **Procurement**, **Accept and order** (the escrow needs enough free money; if not, it says how much to add).
- **Supplier:** **Mark as delivered**. **Project manager:** **Approve delivery and pay**.

## 7. The rest

- **Messages:** send a team message and a private one; watch the unread count.
- **Documents:** upload a PDF, add a new version, make one "client and manager only" and check the contractor can't see it.
- **Verification:** as the contractor, upload documents and send them for review; as admin, approve. (With the strict
  setting on, this is what unlocks withdrawals.)
- **Dashboards and statement:** check each role's dashboard, then **Download CSV** for the wallet statement.
- **Admin:** **Audit logs** shows who did what; **Settings** shows the system check.

## What to write down

For anything that looks wrong, note: who you were signed in as, the page, what you pressed, what you expected, and what
happened (a screenshot helps). Send that to the developer.
