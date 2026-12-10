/* =============================================================================
 * src/config/helpText.ts
 *
 * Every side note in the app, in one place. Edit the wording here; nothing else
 * needs to change.
 *
 *  - Page notes: HELP_BY_TITLE matches a page by its title, so any page whose
 *    title is listed gets an (i) next to it automatically.
 *  - In-page notes: <InfoTip id="trustScore" /> next to any label or heading.
 *
 * Keep each note to one or two short sentences, in plain words.
 * ========================================================================== */

export interface HelpNote {
  title: string
  body: string
}

export const HELP = {
  /* ---- money ---- */
  escrow: {
    title: 'Escrow',
    body: 'Escrow holds the client’s money safely while work is done. It is released to the contractor only after each milestone is verified and approved.',
  },
  payments: {
    title: 'Payments',
    body: 'Everything you have been paid or are waiting on. Payment requests show what is awaiting approval and what has been released.',
  },
  /* ---- project work ---- */
  projects: {
    title: 'Projects',
    body: 'Each project has its own milestones, evidence, documents, payments and team. Open one to see where it stands.',
  },
  milestones: {
    title: 'Milestones',
    body: 'Milestones split a project into stages. Each one needs proof of work and an approval before its payment is released.',
  },
  evidence: {
    title: 'Evidence',
    body: 'Photos, videos and documents that prove work was done. A project manager checks evidence before a milestone can be approved.',
  },
  decisions: {
    title: 'Decisions',
    body: 'Things waiting for your answer, like approving a payment, accepting a contract or confirming a change. Each answer is recorded on the project.',
  },
  monitoring: {
    title: 'Site monitoring',
    body: 'Daily reports and site photos from the build. They keep everyone updated and feed into milestone checks.',
  },
  inspections: {
    title: 'Inspections',
    body: 'Scheduled site visits that check quality and safety. Results can block or clear a milestone.',
  },
  risks: {
    title: 'Risk alerts',
    body: 'Early warnings such as delays, budget overruns or missing evidence, so problems are handled before they grow.',
  },
  disputes: {
    title: 'Disputes',
    body: 'If you disagree about work or payment, raise a dispute. The disputed amount is frozen in escrow until it is resolved.',
  },
  passport: {
    title: 'Property Passport',
    body: 'A verified record of your property: ownership, land documents, designs, contracts, inspections and handover. It stays with the property.',
  },
  documents: {
    title: 'Documents',
    body: 'Your document vault. Files here can be verified, versioned and shared with the people on your project.',
  },
  /* ---- buying and selling ---- */
  procurement: {
    title: 'Procurement',
    body: 'Where materials are requested, quoted, ordered and delivered. Start with a material request and suppliers will send quotations.',
  },
  quotations: {
    title: 'Quotation requests',
    body: 'Buyers asking you for a price. Reply with your price and delivery time. The buyer picks the best offer.',
  },
  purchaseOrders: {
    title: 'Purchase orders',
    body: 'A confirmed order to a supplier. Payment is held in escrow and released once delivery is verified.',
  },
  deliveries: {
    title: 'Deliveries',
    body: 'Track materials on their way. A delivery is verified on site before the supplier is paid.',
  },
  catalogue: {
    title: 'Catalogue',
    body: 'The materials you sell. Add items with a price and stock level so buyers can request quotations. Verified items rank higher.',
  },
  suppliers: {
    title: 'Suppliers',
    body: 'Verified material suppliers. Compare trust scores, delivery times and stock before you request a quote.',
  },
  /* ---- finding and hiring people ---- */
  marketplace: {
    title: 'Marketplace',
    body: 'Find work and people. Project Marketplace lists projects open for bids. Artisan Marketplace lists skilled tradespeople you can invite onto your projects.',
  },
  bids: {
    title: 'Bids',
    body: 'Your offers on projects. Compare price, timeline and track record, then award the contract to one bidder.',
  },
  contractors: {
    title: 'Contractors',
    body: 'Verified contractors you can invite to bid. Trust scores come from completed milestones, on-time payments and reviews.',
  },
  professionals: {
    title: 'Professionals',
    body: 'Architects, engineers and surveyors for design, supervision and approvals. Invite them to your project.',
  },
  proposals: {
    title: 'Proposals',
    body: 'Your offers to clients: scope, fee and timeline. Clients can accept, decline or ask questions.',
  },
  invitations: {
    title: 'Service invitations',
    body: 'Clients asking you to work on their project. Review the scope and fee, then accept or decline.',
  },
  deliverables: {
    title: 'Deliverables',
    body: 'Drawings, reports and documents you hand over. The client reviews each one before payment is released.',
  },
  buildTeam: {
    title: 'Build Team',
    body: 'The people who work on your sites. You choose what each person can do: upload proof, update progress or see financials.',
  },
  /* ---- your account ---- */
  verification: {
    title: 'Verification',
    body: 'Checks that you and your business are real. Verified accounts show a badge, rank higher and unlock higher payment limits.',
  },
  companyProfile: {
    title: 'Public profile',
    body: 'Your shop window: how clients and suppliers see you, with your trade, portfolio, ratings and verification badge. Keep it up to date to win more work.',
  },
  organisation: {
    title: 'Organisation',
    body: 'The back office of your company account: legal and tax details, your office members, their roles and what each role may do. Site crew are managed in Build Team, and your shop window is your Public Profile.',
  },
  profile: {
    title: 'Your profile',
    body: 'Your personal details, verification and security. Your public business profile is separate.',
  },
  settings: {
    title: 'Account settings',
    body: 'Preferences and security for your sign-in, like password and two-factor protection.',
  },
  updates: {
    title: 'Updates',
    body: 'Everything that changed on your projects. Items marked “action required” are waiting for you.',
  },
  messages: {
    title: 'Messages',
    body: 'Conversations with the people on your projects. They stay linked to the project record.',
  },
  /* ---- reports and admin ---- */
  reports: {
    title: 'Reports',
    body: 'Summaries of progress, money and compliance across your projects. Export or print any report.',
  },
  analytics: {
    title: 'Analytics',
    body: 'Trends across projects, payments, contractors and risk, to spot what needs attention.',
  },
  compliance: {
    title: 'Compliance',
    body: 'Checks that rules and approvals are being followed, with exceptions flagged for review.',
  },
  users: {
    title: 'Users',
    body: 'Everyone on the platform. Admins can review accounts, roles and activity here.',
  },
  /* ---- small in-page notes ---- */
  trustScore: {
    title: 'Trust score',
    body: 'A score out of 100 built from completed milestones, on-time payments, verification and dispute history. Higher scores win more work.',
  },
  siteAccess: {
    title: 'Site access',
    body: 'What this person may do for you. Upload proof adds photos and notes. Update progress posts daily logs. View financials shows rates and payments. Tap a chip to switch it on or off.',
  },
} as const satisfies Record<string, HelpNote>

export type HelpKey = keyof typeof HELP

/** Page title (lower case) -> note. Pages whose title is listed get an (i) automatically. */
const HELP_BY_TITLE: Record<string, HelpKey> = {
  escrow: 'escrow',
  'escrow wallet': 'escrow',
  'escrow oversight': 'escrow',
  payments: 'payments',
  'your projects': 'projects',
  'all projects': 'projects',
  'assigned projects': 'projects',
  'project overview': 'projects',
  'project control': 'projects',
  'active milestones': 'milestones',
  milestone: 'milestones',
  'milestone verification': 'milestones',
  'milestone approvals': 'milestones',
  'new milestone': 'milestones',
  evidence: 'evidence',
  'review evidence': 'evidence',
  decisions: 'decisions',
  approval: 'decisions',
  'approval history': 'decisions',
  'site monitoring': 'monitoring',
  inspections: 'inspections',
  'risk alerts': 'risks',
  disputes: 'disputes',
  'property passport': 'passport',
  'digital property passport': 'passport',
  documents: 'documents',
  procurement: 'procurement',
  'material requests': 'procurement',
  'procurement oversight': 'procurement',
  'quotation requests': 'quotations',
  'purchase orders': 'purchaseOrders',
  deliveries: 'deliveries',
  catalogue: 'catalogue',
  suppliers: 'suppliers',
  supplier: 'suppliers',
  marketplace: 'marketplace',
  bids: 'bids',
  bid: 'bids',
  'bid comparison': 'bids',
  'award contract': 'bids',
  contractors: 'contractors',
  'contractor profile': 'contractors',
  'contractor details': 'contractors',
  portfolio: 'contractors',
  professionals: 'professionals',
  'professional profile': 'professionals',
  proposals: 'proposals',
  'service invitations': 'invitations',
  deliverables: 'deliverables',
  'build team': 'buildTeam',
  verification: 'verification',
  'verification queue': 'verification',
  'company verification': 'verification',
  'business verification': 'verification',
  'contractor verification': 'verification',
  'public profile': 'companyProfile',
  'company profile': 'companyProfile',
  'expert profile': 'companyProfile',
  storefront: 'companyProfile',
  organisation: 'organisation',
  profile: 'profile',
  'account settings': 'settings',
  updates: 'updates',
  notifications: 'updates',
  'notification preferences': 'updates',
  messages: 'messages',
  reports: 'reports',
  analytics: 'analytics',
  compliance: 'compliance',
  users: 'users',
}

export const helpForTitle = (title?: string): HelpKey | undefined =>
  title ? HELP_BY_TITLE[title.trim().toLowerCase()] : undefined
