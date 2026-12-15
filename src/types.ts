export type JobStatus =
  | 'scheduled'
  | 'searching'
  | 'assigned'
  | 'en_route'
  | 'arrived'
  | 'diagnosing'
  | 'awaiting_approval'
  | 'repairing'
  | 'payment_pending'
  | 'completed'
  | 'cancelled'
  | 'unassigned';

export const ACTIVE_STATUSES: JobStatus[] = [
  'assigned',
  'en_route',
  'arrived',
  'diagnosing',
  'awaiting_approval',
  'repairing',
  'payment_pending',
];

export const OPEN_STATUSES: JobStatus[] = ['searching', 'unassigned'];

export const STATUS_LABEL: Record<JobStatus, string> = {
  scheduled: 'Scheduled',
  searching: 'Finding a technician',
  assigned: 'Technician assigned',
  en_route: 'Technician on the way',
  arrived: 'Technician arrived',
  diagnosing: 'Diagnosing',
  awaiting_approval: 'Waiting for quote approval',
  repairing: 'Repair in progress',
  payment_pending: 'Payment pending',
  completed: 'Completed',
  cancelled: 'Cancelled',
  unassigned: 'No technician found',
};

export type Duty = 'offline' | 'online' | 'busy';
export type PaymentMethod = 'cash' | 'upi' | 'online';
export type JobView = 'partner' | 'admin' | 'public';

export interface QuoteItem {
  sku: string;
  name: string;
  qty: number;
  unitPrice: number;
  amount: number;
  inKit: boolean;
}

export interface Quote {
  version: number;
  items: QuoteItem[];
  labour: number;
  partsTotal: number;
  total: number;
  note?: string;
  status: 'pending' | 'approved' | 'rejected';
  sentAt: string;
  decidedAt?: string;
  decidedBy?: 'customer' | 'partner_onsite' | 'simulated_customer';
}

export interface Diagnosis {
  checks: Record<string, 'ok' | 'issue' | 'na'>;
  notes?: string;
  serial?: string;
  updatedAt: string;
}

export interface Photo {
  url: string;
  tag: 'before' | 'after' | 'damage' | 'serial';
  at: string;
}

export interface EarningBreakdown {
  labourShare: number;
  partsCommission: number;
  distancePay: number;
  expressBonus: number;
  total: number;
}
