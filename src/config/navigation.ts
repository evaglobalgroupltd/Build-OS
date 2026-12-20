
import { isLive } from '@/lib/api'
import type { UserRole, NavItem } from '@/types'

/**
 * Build OS navigation
 * ---------------------------------------------------------------------------
 * Single source of truth for sidebar navigation.
 *
 * Every path defined here must have a matching <Route> in app/routes.tsx.
 *
 * Client architecture:
 *
 * Overview
 * Projects
 * Decisions
 * Escrow
 * Procurement
 * Reports
 * Messages
 * Updates
 * Property Passport
 * Disputes
 *
 * The ordering intentionally follows the client's operating workflow:
 *
 * Understand → Manage Projects → Make Decisions → Secure Funds
 * → Procure → Review → Communicate → Track → Verify → Resolve
 * ---------------------------------------------------------------------------
 */

export const navByRole: Record<UserRole, NavItem[]> = {
  /* =========================================================================
   * CLIENT
   * ========================================================================= */

  client: [
    {
      label: 'Overview',
      path: '/app/client',
      icon: 'LayoutDashboard',
    },

    {
      label: 'Projects',
      path: '/app/client/projects',
      icon: 'Building2',
    },

    {
      label: 'Decisions',
      path: '/app/client/decisions',
      icon: 'GitPullRequestArrow',
    },

    {
      label: 'Escrow',
      path: '/app/client/escrow',
      icon: 'ShieldCheck',
    },

    {
      label: 'Procurement',
      path: '/app/client/procurement',
      icon: 'PackageSearch',
    },

    {
      label: 'Reports',
      path: '/app/client/reports',
      icon: 'FileBarChart',
    },

    {
      label: 'Messages',
      path: '/app/client/messages',
      icon: 'MessagesSquare',
    },

    {
      label: 'Updates',
      path: '/app/client/updates',
      icon: 'BellRing',
    },

    {
      label: 'Property Passport',
      path: '/app/client/passport',
      icon: 'BadgeCheck',
    },

    {
      label: 'Disputes',
      path: '/app/client/disputes',
      icon: 'Scale',
    },

    {
      label: 'Contractors',
      path: '/app/client/contractors',
      icon: 'HardHat',
    },

    {
      label: 'Professionals',
      path: '/app/client/professionals',
      icon: 'Briefcase',
    },

    {
      label: 'Suppliers',
      path: '/app/client/suppliers',
      icon: 'Store',
    },

    {
      label: 'Bids',
      path: '/app/client/bids',
      icon: 'Gavel',
    },

    {
      label: 'Verification',
      path: '/app/client/verification',
      icon: 'ShieldCheck',
    },
  ],

  // Diaspora clients use the client workspace (same /app/client routes).
  get diaspora_client() {
    return this.client
  },

  /* =========================================================================
   * CONTRACTOR
   * ========================================================================= */

  contractor: [
    {
      label: 'Overview',
      path: '/app/contractor',
      icon: 'LayoutDashboard',
    },

    {
      label: 'Marketplace',
      path: '/app/contractor/available',
      icon: 'Store',
    },

    {
      label: 'Build Team',
      path: '/app/contractor/team',
      icon: 'Users',
    },

    {
      label: 'My Bids',
      path: '/app/contractor/bids',
      icon: 'Gavel',
    },

    {
      label: 'Materials',
      path: '/app/contractor/procurement',
      icon: 'PackageSearch',
    },

    {
      label: 'Active Milestones',
      path: '/app/contractor/milestones',
      icon: 'ListChecks',
    },

    {
      label: 'Material Requests',
      path: '/app/contractor/materials',
      icon: 'PackageSearch',
    },

    {
      label: 'Reports',
      path: '/app/contractor/reports',
      icon: 'FileBarChart',
    },

    {
      label: 'Payments',
      path: '/app/contractor/payments',
      icon: 'Wallet',
    },

    {
      label: 'Disputes',
      path: '/app/contractor/disputes',
      icon: 'Scale',
    },

    {
      label: 'Decisions',
      path: '/app/contractor/decisions',
      icon: 'GitPullRequestArrow',
    },

    {
      label: 'Messages',
      path: '/app/contractor/messages',
      icon: 'MessagesSquare',
    },

    {
      label: 'Updates',
      path: '/app/contractor/updates',
      icon: 'BellRing',
    },


    {
      label: 'Suppliers',
      path: '/app/contractor/suppliers',
      icon: 'Store',
    },

    {
      label: 'Site Monitoring',
      path: '/app/contractor/monitoring',
      icon: 'Activity',
    },

    {
      label: 'Public Profile',
      path: '/app/contractor/company',
      icon: 'Building2',
    },

    {
      label: 'Organisation',
      path: '/app/contractor/organization',
      icon: 'Network',
    },

    {
      label: 'Verification',
      path: '/app/contractor/verification',
      icon: 'ShieldCheck',
    },

    ...(isLive ? [{ label: 'My Projects', path: '/app/contractor/work', icon: 'FolderKanban' }] : []),
  ],

  /* =========================================================================
   * MARKET PLACE
   * ========================================================================= */

  market_place: [
    {
      label: 'Overview',
      path: '/app/market',
      icon: 'LayoutDashboard',
    },

    {
      label: 'Catalogue',
      path: '/app/market/catalogue',
      icon: 'Boxes',
    },

    {
      label: 'Quotation Requests',
      path: '/app/market/quotations',
      icon: 'FileText',
    },

    {
      label: 'Purchase Orders',
      path: '/app/market/orders',
      icon: 'ClipboardList',
    },

    {
      label: 'Deliveries',
      path: '/app/market/deliveries',
      icon: 'Truck',
    },

    {
      label: 'Payments',
      path: '/app/market/payments',
      icon: 'Wallet',
    },

    {
      label: 'Disputes',
      path: '/app/market/disputes',
      icon: 'Scale',
    },

    {
      label: 'Decisions',
      path: '/app/market/decisions',
      icon: 'GitPullRequestArrow',
    },

    {
      label: 'Messages',
      path: '/app/market/messages',
      icon: 'MessagesSquare',
    },

    {
      label: 'Updates',
      path: '/app/market/updates',
      icon: 'BellRing',
    },


    {
      label: 'Storefront',
      path: '/app/market/storefront',
      icon: 'Store',
    },

    {
      label: 'Organisation',
      path: '/app/market/organization',
      icon: 'Network',
    },

    {
      label: 'Verification',
      path: '/app/market/verification',
      icon: 'ShieldCheck',
    },
  ],

  /* =========================================================================
   * PROJECT MANAGER
   * ========================================================================= */

  project_manager: [
    {
      label: 'Overview',
      path: '/app/pm',
      icon: 'LayoutDashboard',
    },

    {
      label: 'Assigned Projects',
      path: '/app/pm/projects',
      icon: 'Building2',
    },

    {
      label: 'Inspections',
      path: '/app/pm/inspections',
      icon: 'ClipboardCheck',
    },

    {
      label: 'Milestone Verification',
      path: '/app/pm/milestones',
      icon: 'ListChecks',
    },

    {
      label: 'Evidence',
      path: '/app/pm/evidence',
      icon: 'FolderCheck',
    },

    {
      label: 'Risk Alerts',
      path: '/app/pm/risks',
      icon: 'TriangleAlert',
    },

    {
      label: 'Disputes',
      path: '/app/pm/disputes',
      icon: 'Scale',
    },

    {
      label: 'Reports',
      path: '/app/pm/reports',
      icon: 'FileBarChart',
    },

    {
      label: 'Decisions',
      path: '/app/pm/decisions',
      icon: 'GitPullRequestArrow',
    },

    {
      label: 'Materials',
      path: '/app/pm/procurement',
      icon: 'PackageSearch',
    },

    {
      label: 'Messages',
      path: '/app/pm/messages',
      icon: 'MessagesSquare',
    },

    {
      label: 'Updates',
      path: '/app/pm/updates',
      icon: 'BellRing',
    },


    {
      label: 'Site Monitoring',
      path: '/app/pm/monitoring',
      icon: 'Activity',
    },

    {
      label: 'Verification',
      path: '/app/pm/verification',
      icon: 'ShieldCheck',
    },
  ],

  /* =========================================================================
   * PROFESSIONAL EXPERT
   * ========================================================================= */

  professional: [
    {
      label: 'Overview',
      path: '/app/professional',
      icon: 'LayoutDashboard',
    },

    {
      label: 'Service Invitations',
      path: '/app/professional/invitations',
      icon: 'Mail',
    },

    {
      label: 'Proposals',
      path: '/app/professional/proposals',
      icon: 'FileText',
    },

    {
      label: 'Deliverables',
      path: '/app/professional/deliverables',
      icon: 'FolderCheck',
    },

    {
      label: 'Payments',
      path: '/app/professional/payments',
      icon: 'Wallet',
    },

    {
      label: 'Decisions',
      path: '/app/professional/decisions',
      icon: 'GitPullRequestArrow',
    },

    {
      label: 'Messages',
      path: '/app/professional/messages',
      icon: 'MessagesSquare',
    },

    {
      label: 'Updates',
      path: '/app/professional/updates',
      icon: 'BellRing',
    },


    {
      label: 'Expert Profile',
      path: '/app/professional/expert-profile',
      icon: 'UserSquare',
    },

    {
      label: 'Organisation',
      path: '/app/professional/organization',
      icon: 'Network',
    },

    {
      label: 'Verification',
      path: '/app/professional/verification',
      icon: 'ShieldCheck',
    },

    ...(isLive ? [{ label: 'My Projects', path: '/app/professional/work', icon: 'FolderKanban' }] : []),
  ],

  /* =========================================================================
   * ADMIN
   * ========================================================================= */

  admin: [
    {
      label: 'Overview',
      path: '/app/admin',
      icon: 'LayoutDashboard',
    },

    {
      label: 'Users',
      path: '/app/admin/users',
      icon: 'Users',
    },

    {
      label: 'Verification Queue',
      path: '/app/admin/verification',
      icon: 'BadgeCheck',
    },

    {
      label: 'Projects',
      path: '/app/admin/projects',
      icon: 'Building2',
    },

    {
      label: 'Marketplace',
      path: '/app/admin/marketplace',
      icon: 'Boxes',
    },

    {
      label: 'Procurement',
      path: '/app/admin/procurement',
      icon: 'PackageSearch',
    },

    {
      label: 'Escrow Oversight',
      path: '/app/admin/escrow',
      icon: 'Wallet',
    },

    {
      label: 'Disputes',
      path: '/app/admin/disputes',
      icon: 'Gavel',
    },

    {
      label: 'Compliance',
      path: '/app/admin/compliance',
      icon: 'ShieldCheck',
    },

    {
      label: 'Reports',
      path: '/app/admin/reports',
      icon: 'FileBarChart',
    },

    {
      label: 'Analytics',
      path: '/app/admin/analytics',
      icon: 'ChartColumn',
    },

    {
      label: 'Decisions',
      path: '/app/admin/decisions',
      icon: 'GitPullRequestArrow',
    },

    {
      label: 'Messages',
      path: '/app/admin/messages',
      icon: 'MessagesSquare',
    },

    {
      label: 'Updates',
      path: '/app/admin/updates',
      icon: 'BellRing',
    },

    {
      label: 'Contractors',
      path: '/app/admin/contractors',
      icon: 'HardHat',
    },

    {
      label: 'Professionals',
      path: '/app/admin/professionals',
      icon: 'Briefcase',
    },

    {
      label: 'Site Monitoring',
      path: '/app/admin/monitoring',
      icon: 'Activity',
    },

    {
      label: 'Organisations',
      path: '/app/admin/organizations',
      icon: 'Network',
    },
  ],
}

/* ============================================================================
 * ROLE LABELS
 * ========================================================================== */

export const roleLabels: Record<UserRole, string> = {
  client: 'Client',
  diaspora_client: 'Diaspora Client',
  contractor: 'Contractor',
  market_place: 'Market Place',
  project_manager: 'Project Manager',
  professional: 'Professional Expert',
  admin: 'Build OS Admin',
}
