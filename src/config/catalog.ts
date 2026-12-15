/**
 * Business catalogue: services, spare parts, zones, tiers, incentives and pricing rules.
 * Kept in code so it is typed, versioned and identical across environments.
 */

export const BRAND = {
  name: 'FixGo',
  partnerApp: 'FixGo Partner',
  tagline: 'Laptop repair at the doorstep in 60 minutes',
  supportPhone: '1800-123-4567',
};

export type Skill =
  | 'diagnostics'
  | 'display'
  | 'keyboard'
  | 'power'
  | 'upgrade'
  | 'thermal'
  | 'board'
  | 'body'
  | 'software'
  | 'data';

export const SKILLS: { key: Skill; name: string }[] = [
  { key: 'diagnostics', name: 'Diagnostics' },
  { key: 'display', name: 'Display & panels' },
  { key: 'keyboard', name: 'Keyboard & touchpad' },
  { key: 'power', name: 'Battery & power' },
  { key: 'upgrade', name: 'RAM / SSD upgrades' },
  { key: 'thermal', name: 'Cooling & cleaning' },
  { key: 'board', name: 'Board / chip level' },
  { key: 'body', name: 'Hinge & body' },
  { key: 'software', name: 'OS & software' },
  { key: 'data', name: 'Data recovery' },
];

export interface ServiceDef {
  key: string;
  name: string;
  category: 'repair' | 'upgrade' | 'maintenance' | 'diagnostics' | 'software';
  skill: Skill;
  labour: number; // ₹, customer labour charge before surge
  durationMin: number;
  icon: string;
  description: string;
  suggestedParts: string[];
  demandWeight: number;
  issues: string[];
}

export const SERVICES: ServiceDef[] = [
  {
    key: 'diagnostics',
    name: 'Doorstep Diagnostics',
    category: 'diagnostics',
    skill: 'diagnostics',
    labour: 299,
    durationMin: 30,
    icon: 'stethoscope',
    description: '40-point hardware health check with a written report',
    suggestedParts: ['CMOS-2032'],
    demandWeight: 1.4,
    issues: [
      'Random restarts during video calls, need a full check-up',
      'Blue screen errors twice a day',
      'Laptop beeps 3 times and does not boot',
      'Very slow after Windows update, not sure what is wrong',
    ],
  },
  {
    key: 'screen_replacement',
    name: 'Screen Replacement',
    category: 'repair',
    skill: 'display',
    labour: 699,
    durationMin: 60,
    icon: 'monitor',
    description: 'Cracked, flickering or dead panel replaced with an OEM-grade display',
    suggestedParts: ['SCR-156-FHD', 'SCR-14-FHD'],
    demandWeight: 1.1,
    issues: [
      'Screen cracked after a fall, display shows vertical lines',
      'Display flickering with a black patch on the left side',
      'Backlight dead, picture visible only with a torch',
    ],
  },
  {
    key: 'keyboard_replacement',
    name: 'Keyboard Replacement',
    category: 'repair',
    skill: 'keyboard',
    labour: 499,
    durationMin: 45,
    icon: 'keyboard',
    description: 'Faulty or liquid-damaged keyboard swapped and tested',
    suggestedParts: ['KB-HP-15', 'KB-DELL-15', 'KB-LEN-14'],
    demandWeight: 1.0,
    issues: [
      'E, R and T keys not working after a coffee spill',
      'Keyboard typing random characters on its own',
      'Space bar and Enter key stuck',
    ],
  },
  {
    key: 'battery_replacement',
    name: 'Battery Replacement',
    category: 'repair',
    skill: 'power',
    labour: 399,
    durationMin: 30,
    icon: 'battery',
    description: 'Swollen or weak battery replaced with a warranty-backed cell',
    suggestedParts: ['BAT-HP-3C', 'BAT-DELL-4C', 'BAT-LEN-3C'],
    demandWeight: 1.2,
    issues: [
      'Battery drains in 30 minutes, touchpad is lifting (swollen?)',
      'Laptop shuts down suddenly below 40%',
      'Battery not charging beyond 60%',
    ],
  },
  {
    key: 'ram_upgrade',
    name: 'RAM Upgrade',
    category: 'upgrade',
    skill: 'upgrade',
    labour: 299,
    durationMin: 20,
    icon: 'memory-stick',
    description: 'Compatible RAM installed and stress-tested',
    suggestedParts: ['RAM-8-DDR4', 'RAM-16-DDR4', 'RAM-16-DDR5'],
    demandWeight: 0.9,
    issues: [
      'Laptop hangs with Chrome + Excel open, want 16GB RAM',
      'Need more RAM for Android Studio',
    ],
  },
  {
    key: 'ssd_upgrade',
    name: 'SSD Upgrade + Cloning',
    category: 'upgrade',
    skill: 'upgrade',
    labour: 599,
    durationMin: 60,
    icon: 'hard-drive',
    description: 'NVMe/SATA SSD fitted with full data migration',
    suggestedParts: ['SSD-512-NVME', 'SSD-1T-NVME', 'SSD-512-SATA'],
    demandWeight: 1.0,
    issues: [
      'Boot takes 3 minutes, want an SSD with my data moved',
      'Storage full, upgrade to 1TB SSD please',
    ],
  },
  {
    key: 'thermal_service',
    name: 'Deep Cleaning & Thermal Paste',
    category: 'maintenance',
    skill: 'thermal',
    labour: 649,
    durationMin: 50,
    icon: 'fan',
    description: 'Fan cleaning, premium thermal paste and temperature validation',
    suggestedParts: ['PASTE-MX', 'FAN-CPU'],
    demandWeight: 1.0,
    issues: [
      'Overheating and loud fan noise during Teams calls',
      'Laptop very hot and throttling while gaming',
    ],
  },
  {
    key: 'charging_port',
    name: 'Charging Port / DC Jack Repair',
    category: 'repair',
    skill: 'board',
    labour: 549,
    durationMin: 60,
    icon: 'plug',
    description: 'Loose or dead charging port re-soldered or replaced',
    suggestedParts: ['DCJ-UNI', 'USBC-PD', 'ADP-65W'],
    demandWeight: 0.8,
    issues: [
      'Charger must be held at an angle to charge',
      'Not charging at all, charging LED is off',
    ],
  },
  {
    key: 'hinge_repair',
    name: 'Hinge & Body Repair',
    category: 'repair',
    skill: 'body',
    labour: 599,
    durationMin: 60,
    icon: 'laptop',
    description: 'Broken hinges and cracked mounts fixed or replaced',
    suggestedParts: ['HNG-PAIR'],
    demandWeight: 0.7,
    issues: ['Left hinge broken, lid wobbles', 'Body cracked near the hinge, screen loose'],
  },
  {
    key: 'motherboard_repair',
    name: 'Motherboard Chip-level Repair',
    category: 'repair',
    skill: 'board',
    labour: 1499,
    durationMin: 120,
    icon: 'cpu',
    description: 'Power-rail, IC and short-circuit repairs by certified board engineers',
    suggestedParts: ['CMOS-2032'],
    demandWeight: 0.5,
    issues: ['No power at all, no lights', 'Dead after a power surge last night'],
  },
  {
    key: 'os_install',
    name: 'OS Install & Setup',
    category: 'software',
    skill: 'software',
    labour: 499,
    durationMin: 60,
    icon: 'disc',
    description: 'Clean Windows/Linux install with drivers, updates and backup',
    suggestedParts: [],
    demandWeight: 0.8,
    issues: ['Need Windows 11 reinstall with drivers and Office', 'Virus pop-ups everywhere, want a clean install'],
  },
  {
    key: 'data_recovery',
    name: 'Data Recovery',
    category: 'software',
    skill: 'data',
    labour: 1299,
    durationMin: 90,
    icon: 'database',
    description: 'Recovery from failing disks, deleted partitions and dead laptops',
    suggestedParts: ['SSD-512-SATA'],
    demandWeight: 0.4,
    issues: ['HDD not detected, need my office files back', 'Deleted a partition by mistake'],
  },
  {
    key: 'liquid_damage',
    name: 'Liquid Damage Treatment',
    category: 'repair',
    skill: 'board',
    labour: 999,
    durationMin: 90,
    icon: 'droplets',
    description: 'Ultrasonic cleaning, corrosion treatment and board recovery',
    suggestedParts: ['KB-HP-15', 'KB-DELL-15'],
    demandWeight: 0.5,
    issues: ['Tea spilled on the keyboard, laptop will not turn on', 'Rain water got inside the bag'],
  },
];

export const SERVICE_MAP = new Map(SERVICES.map((s) => [s.key, s]));

export interface PartDef {
  sku: string;
  name: string;
  category: 'memory' | 'storage' | 'battery' | 'keyboard' | 'display' | 'power' | 'body' | 'cooling' | 'misc';
  price: number; // customer price ₹
  brand?: string;
}

export const PARTS: PartDef[] = [
  { sku: 'RAM-8-DDR4', name: '8GB DDR4 3200 SO-DIMM', category: 'memory', price: 2199 },
  { sku: 'RAM-16-DDR4', name: '16GB DDR4 3200 SO-DIMM', category: 'memory', price: 3899 },
  { sku: 'RAM-16-DDR5', name: '16GB DDR5 4800 SO-DIMM', category: 'memory', price: 4499 },
  { sku: 'SSD-512-NVME', name: '512GB NVMe Gen3 SSD', category: 'storage', price: 3299 },
  { sku: 'SSD-1T-NVME', name: '1TB NVMe Gen4 SSD', category: 'storage', price: 5799 },
  { sku: 'SSD-512-SATA', name: '512GB 2.5" SATA SSD', category: 'storage', price: 2899 },
  { sku: 'BAT-HP-3C', name: 'HP 3-cell battery 41Wh', category: 'battery', price: 3499, brand: 'HP' },
  { sku: 'BAT-DELL-4C', name: 'Dell 4-cell battery 54Wh', category: 'battery', price: 3999, brand: 'Dell' },
  { sku: 'BAT-LEN-3C', name: 'Lenovo 3-cell battery 45Wh', category: 'battery', price: 3299, brand: 'Lenovo' },
  { sku: 'KB-HP-15', name: 'HP 15" backlit keyboard', category: 'keyboard', price: 1899, brand: 'HP' },
  { sku: 'KB-DELL-15', name: 'Dell 15" keyboard', category: 'keyboard', price: 1699, brand: 'Dell' },
  { sku: 'KB-LEN-14', name: 'Lenovo 14" keyboard', category: 'keyboard', price: 1599, brand: 'Lenovo' },
  { sku: 'SCR-156-FHD', name: '15.6" FHD IPS panel (30-pin)', category: 'display', price: 4999 },
  { sku: 'SCR-14-FHD', name: '14" FHD IPS panel (30-pin)', category: 'display', price: 4599 },
  { sku: 'DCJ-UNI', name: 'DC jack assembly', category: 'power', price: 499 },
  { sku: 'USBC-PD', name: 'USB-C PD charging board', category: 'power', price: 899 },
  { sku: 'ADP-65W', name: '65W charger adapter', category: 'power', price: 1499 },
  { sku: 'HNG-PAIR', name: 'Hinge pair (L + R)', category: 'body', price: 1199 },
  { sku: 'FAN-CPU', name: 'CPU cooling fan', category: 'cooling', price: 1099 },
  { sku: 'PASTE-MX', name: 'Premium thermal paste', category: 'cooling', price: 299 },
  { sku: 'CMOS-2032', name: 'CMOS battery CR2032', category: 'misc', price: 149 },
];

export const PART_MAP = new Map(PARTS.map((p) => [p.sku, p]));

/** Default kit a new technician carries in the bag. */
export const STARTER_KIT: Record<string, number> = {
  'RAM-8-DDR4': 3,
  'RAM-16-DDR4': 2,
  'RAM-16-DDR5': 1,
  'SSD-512-NVME': 3,
  'SSD-1T-NVME': 1,
  'SSD-512-SATA': 2,
  'BAT-HP-3C': 1,
  'BAT-DELL-4C': 2,
  'BAT-LEN-3C': 1,
  'KB-HP-15': 1,
  'KB-DELL-15': 1,
  'KB-LEN-14': 2,
  'SCR-156-FHD': 2,
  'SCR-14-FHD': 1,
  'DCJ-UNI': 4,
  'USBC-PD': 2,
  'ADP-65W': 1,
  'HNG-PAIR': 2,
  'FAN-CPU': 2,
  'PASTE-MX': 6,
  'CMOS-2032': 8,
};

export const LOW_STOCK_THRESHOLD = 1;

export const DEVICE_BRANDS: { name: string; weight: number; models: string[] }[] = [
  { name: 'HP', weight: 28, models: ['Pavilion 15', 'Victus 16', 'EliteBook 840 G8', '15s-fq5000', 'Envy x360 13'] },
  { name: 'Dell', weight: 24, models: ['Inspiron 15 3520', 'Vostro 3420', 'Latitude 5420', 'G15 5520', 'XPS 13 9310'] },
  { name: 'Lenovo', weight: 22, models: ['IdeaPad Slim 3', 'ThinkPad E14', 'Legion 5', 'ThinkBook 15', 'Yoga 7i'] },
  { name: 'ASUS', weight: 10, models: ['VivoBook 15', 'TUF Gaming A15', 'ZenBook 14', 'ROG Strix G15'] },
  { name: 'Acer', weight: 8, models: ['Aspire 7', 'Nitro 5', 'Swift 3', 'Aspire Lite'] },
  { name: 'Apple', weight: 4, models: ['MacBook Air M1', 'MacBook Air M2', 'MacBook Pro 14'] },
  { name: 'MSI', weight: 2, models: ['Modern 14', 'GF63 Thin', 'Katana 15'] },
  { name: 'Samsung', weight: 2, models: ['Galaxy Book3', 'Galaxy Book2 Pro'] },
];

export interface ZoneDef {
  key: string;
  name: string;
  lat: number;
  lng: number;
  pincode: string;
  demand: number;
}

/** Service zones (Chennai). Jobs/partners outside every zone fall back to the nearest one or "Custom". */
export const ZONES: ZoneDef[] = [
  { key: 'guindy', name: 'Guindy', lat: 13.0067, lng: 80.2206, pincode: '600032', demand: 1.0 },
  { key: 'velachery', name: 'Velachery', lat: 12.9791, lng: 80.2209, pincode: '600042', demand: 1.3 },
  { key: 'tnagar', name: 'T. Nagar', lat: 13.0418, lng: 80.2341, pincode: '600017', demand: 1.2 },
  { key: 'adyar', name: 'Adyar', lat: 13.0063, lng: 80.2574, pincode: '600020', demand: 1.1 },
  { key: 'annanagar', name: 'Anna Nagar', lat: 13.085, lng: 80.2101, pincode: '600040', demand: 1.1 },
  { key: 'omr', name: 'OMR · Sholinganallur', lat: 12.901, lng: 80.2279, pincode: '600119', demand: 1.5 },
  { key: 'perungudi', name: 'Perungudi', lat: 12.9654, lng: 80.2461, pincode: '600096', demand: 1.2 },
  { key: 'porur', name: 'Porur', lat: 13.0382, lng: 80.1565, pincode: '600116', demand: 0.9 },
  { key: 'tambaram', name: 'Tambaram', lat: 12.9249, lng: 80.1, pincode: '600045', demand: 0.8 },
  { key: 'nungambakkam', name: 'Nungambakkam', lat: 13.0569, lng: 80.2425, pincode: '600034', demand: 1.0 },
  { key: 'mylapore', name: 'Mylapore', lat: 13.0368, lng: 80.2676, pincode: '600004', demand: 0.9 },
  { key: 'egmore', name: 'Egmore', lat: 13.0732, lng: 80.2609, pincode: '600008', demand: 0.8 },
];

export const ZONE_MAP = new Map(ZONES.map((z) => [z.key, z]));
export const CITY_CENTER = { lat: 13.0245, lng: 80.2205 };

export const STREETS = [
  '2nd Main Road',
  'Gandhi Street',
  'Lake View Road',
  'Bharathi Salai',
  'Kamaraj Avenue',
  'Nehru Street',
  '4th Cross Street',
  'Temple Road',
  'Rajaji Nagar 1st Street',
  'Thiruvalluvar Salai',
  'VGP Layout',
  'Officers Colony',
];

export interface TierDef {
  key: 'bronze' | 'silver' | 'gold' | 'platinum';
  name: string;
  minRating: number;
  minJobs: number;
  minAcceptance: number;
  commission: number; // share of labour paid to the partner
  dispatchBoost: number;
  perks: string[];
}

export const TIERS: TierDef[] = [
  {
    key: 'bronze',
    name: 'Bronze',
    minRating: 0,
    minJobs: 0,
    minAcceptance: 0,
    commission: 0.7,
    dispatchBoost: 0,
    perks: ['70% labour share', 'Weekly payouts'],
  },
  {
    key: 'silver',
    name: 'Silver',
    minRating: 4.3,
    minJobs: 25,
    minAcceptance: 0.7,
    commission: 0.74,
    dispatchBoost: 0.01,
    perks: ['74% labour share', 'Instant payouts', 'Priority support'],
  },
  {
    key: 'gold',
    name: 'Gold',
    minRating: 4.6,
    minJobs: 80,
    minAcceptance: 0.8,
    commission: 0.78,
    dispatchBoost: 0.03,
    perks: ['78% labour share', 'Instant payouts', 'Priority dispatch', 'Free parts delivery'],
  },
  {
    key: 'platinum',
    name: 'Platinum',
    minRating: 4.8,
    minJobs: 200,
    minAcceptance: 0.85,
    commission: 0.82,
    dispatchBoost: 0.05,
    perks: ['82% labour share', 'Zero-fee instant payouts', 'Top dispatch priority', 'Health insurance cover'],
  },
];

export const TIER_MAP = new Map(TIERS.map((t) => [t.key, t]));

export interface IncentiveRule {
  id: string;
  kind: 'daily_jobs' | 'peak_jobs' | 'weekly_jobs';
  title: string;
  description: string;
  target: number;
  reward: number;
  window?: [number, number]; // IST hours [start, end)
}

export const INCENTIVE_RULES: IncentiveRule[] = [
  { id: 'daily_3', kind: 'daily_jobs', title: 'Warm-up', description: 'Complete 3 jobs today', target: 3, reward: 150 },
  { id: 'daily_6', kind: 'daily_jobs', title: 'Pro run', description: 'Complete 6 jobs today', target: 6, reward: 400 },
  { id: 'daily_9', kind: 'daily_jobs', title: 'Legend day', description: 'Complete 9 jobs today', target: 9, reward: 800 },
  {
    id: 'peak_2',
    kind: 'peak_jobs',
    title: 'Evening rush',
    description: 'Complete 2 jobs between 6 PM and 10 PM',
    target: 2,
    reward: 200,
    window: [18, 22],
  },
  { id: 'weekly_30', kind: 'weekly_jobs', title: 'Weekly champion', description: 'Complete 30 jobs this week', target: 30, reward: 2000 },
];

export const PRICING = {
  visitFee: 199,
  expressCustomerFee: 149,
  expressPartnerBonus: 60,
  distanceFreeKm: 2,
  distanceRatePerKm: 7,
  partsCommission: 0.05,
  peakHours: [
    [11, 13],
    [18, 21],
  ] as [number, number][],
  partnerCancelPenalty: 50,
  partnerCancelGraceSec: 120,
  customerCancelCompensation: 40,
  roadFactor: 1.35,
  avgSpeedKmph: 22,
  minPayout: 100,
};

export const DISPATCH = {
  radiiKm: [4, 7, 12, 20],
  maxAttempts: 8,
  retryAfterSec: 8,
  weights: {
    distance: 0.42,
    rating: 0.14,
    acceptance: 0.1,
    idle: 0.16,
    parts: 0.1,
    brand: 0.05,
  },
  staleOnlineMin: 15,
  scheduledLeadMin: 45,
};

export const CANCEL_REASONS_PARTNER = [
  'Vehicle breakdown',
  'Customer not reachable',
  'Location too far / wrong pin',
  'Personal emergency',
  'Required part not available',
];

export const REJECT_REASONS = [
  'Too far from my location',
  'Going offline soon',
  'Do not have required parts',
  'Not my skill area',
  'On a break',
];

export const CUSTOMER_NAMES = [
  'Ramesh Babu',
  'Lakshmi Narayanan',
  'Ayesha Khan',
  'Vikram Iyer',
  'Sneha Raghavan',
  'Harish Kumar',
  'Meena Sundaram',
  'Arjun Prakash',
  'Nisha Fernandes',
  'Gokul Krishnan',
  'Revathi Mohan',
  'Siddharth Rao',
  'Kavya Srinivasan',
  'Abdul Rahman',
  'Janani Venkat',
  'Rohit Menon',
  'Pooja Chandrasekar',
  'Balaji Subramaniam',
  'Divya Bharathi',
  'Farhan Ali',
  'Keerthana Ravi',
  'Manoj Pillai',
  'Shalini Joseph',
  'Prakash Raj',
];

export const DIAGNOSIS_CHECKS = [
  { key: 'power', label: 'Power on / POST' },
  { key: 'display', label: 'Display & backlight' },
  { key: 'keyboard', label: 'Keyboard & touchpad' },
  { key: 'battery', label: 'Battery health' },
  { key: 'charging', label: 'Charging port' },
  { key: 'ports', label: 'USB / HDMI / audio ports' },
  { key: 'thermal', label: 'Fan & temperatures' },
  { key: 'storage', label: 'Storage (SMART)' },
  { key: 'wifi', label: 'Wi-Fi & Bluetooth' },
  { key: 'body', label: 'Hinges & body' },
];
