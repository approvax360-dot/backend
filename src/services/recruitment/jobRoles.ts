import fs from 'fs';
import path from 'path';

export type JobRole = {
  designation: string;
  department: string;
  custom?: boolean;
};

export const DEFAULT_JOB_ROLES: JobRole[] = [
  { designation: 'Managing Director', department: 'Executive' },
  { designation: 'Operations Head', department: 'Executive' },
  { designation: 'Operations Excellence Manager', department: 'Operations & Strategy' },
  { designation: 'Audit Analyst (CA Qualified)', department: 'Audit' },
  { designation: 'Sr. CRM', department: 'CRM' },
  { designation: 'Customer Cordinator', department: 'CRM' },
  { designation: 'Collection Manager', department: 'CRM' },
  { designation: 'Contracts & Billing Eng.', department: 'Engineering' },
  { designation: 'Billing Engineer Executive', department: 'Engineering' },
  { designation: 'Project Manager', department: 'Engineering' },
  { designation: 'MEP Engineer', department: 'Engineering' },
  { designation: 'Estimation Engineer', department: 'Engineering' },
  { designation: 'Planning Engineer', department: 'Engineering' },
  { designation: 'QA / BOQ Engineer', department: 'Engineering' },
  { designation: 'Banking Officer', department: 'Finance' },
  { designation: 'Accounts & Finance Head', department: 'Finance' },
  { designation: 'MIS & Reporting Analyst', department: 'Finance' },
  { designation: 'Payments Officer', department: 'Finance' },
  { designation: 'Statutory Compliance Officer', department: 'Finance' },
  { designation: 'Account Executive', department: 'Finance' },
  { designation: 'HR Head', department: 'Human Resources' },
  { designation: 'HR Operations & Compliance', department: 'Human Resources' },
  { designation: 'Talent Acquisition Manager', department: 'Human Resources' },
  { designation: 'Legal Executive', department: 'Legal' },
  { designation: 'Legal Head', department: 'Legal' },
  { designation: 'Agency Coordinator', department: 'Marketing' },
  { designation: 'Digital Marketing Manager', department: 'Marketing' },
  { designation: 'Liaisoning Executive', department: 'Legal' },
  { designation: 'Procurement Manager', department: 'Procurement' },
  { designation: 'Purchase Executive', department: 'Procurement' },
  { designation: 'Project Sales Manager', department: 'Sales' },
  { designation: 'Closing Manager', department: 'Sales' },
  { designation: 'Closing Team Leader', department: 'Sales' },
  { designation: 'GRE', department: 'Sales' },
  { designation: 'Pre-Sales Manager', department: 'Sales' },
  { designation: 'Sales Head', department: 'Sales' },
  { designation: 'Sourcing Manager', department: 'Sales' },
  { designation: 'Sourcing Team Leader', department: 'Sales' },
  { designation: 'Tele-callers', department: 'Sales' },
  { designation: 'Electrical Supervisor', department: 'Engineering' },
  { designation: 'Finishing Engineer', department: 'Engineering' },
  { designation: 'Plumbing Supervisor', department: 'Engineering' },
  { designation: 'Quality Engineer', department: 'Engineering' },
  { designation: 'RCC Specialist', department: 'Engineering' },
  { designation: 'Site Engineer(s)', department: 'Engineering' },
  { designation: 'Store Keeper', department: 'Engineering' },
  { designation: 'Supervisor', department: 'Engineering' },
  { designation: 'Project Owner', department: 'Operations & Strategy' },
  { designation: 'Portfolio MIS', department: 'Operations & Strategy' },
  { designation: 'Admin Manager', department: 'Administration' },
  { designation: 'Admin Executive', department: 'Administration' },
  { designation: 'Receptionist', department: 'Administration' },
  { designation: 'Office Admin Executive', department: 'Administration' },
  { designation: 'Support Staff', department: 'Administration' },
  { designation: 'ERP Coordinator', department: 'IT' },
  { designation: 'IT / Systems Support', department: 'IT' },
  { designation: 'Liaisoning Executive', department: 'Liaisoning' },
  { designation: 'Cost Control / Budget Analyst', department: 'Finance' },
  { designation: 'SENIOR SUPERVISOR', department: 'Site' },
  { designation: 'PRESALES EXECUTIVE', department: 'Sales' },
  { designation: 'Store Keeper', department: 'Site Engineer' },
  { designation: 'ELECTRICIAN', department: 'Site MEP' },
  { designation: 'Godown Incharge', department: 'Site' },
  { designation: 'Data Analysis', department: 'Data Analysis' },
  { designation: 'Billing', department: 'Purchase' },
];

const STORE_PATH = path.join(process.cwd(), 'data', 'recruitment-job-roles.json');

function roleKey(role: JobRole) {
  return `${role.designation.trim().toLowerCase()}|${role.department.trim().toLowerCase()}`;
}

function cleanRole(role: Partial<JobRole> | null | undefined): JobRole | null {
  const designation = String(role?.designation || '').replace(/\s+/g, ' ').trim();
  const department = String(role?.department || '').replace(/\s+/g, ' ').trim();
  if (!designation) return null;
  return { designation, department: department || 'General', custom: !!role?.custom };
}

function readCustomStore(): Record<string, JobRole[]> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeCustomStore(store: Record<string, JobRole[]>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function listJobRoles(organizationId: string): JobRole[] {
  const custom = (readCustomStore()[organizationId] || []).map((role) => cleanRole({ ...role, custom: true })).filter(Boolean) as JobRole[];
  const merged = [...DEFAULT_JOB_ROLES, ...custom];
  const seen = new Set<string>();
  const roles: JobRole[] = [];
  for (const role of merged) {
    const cleaned = cleanRole(role);
    if (!cleaned) continue;
    const key = roleKey(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    roles.push(cleaned);
  }
  return roles.sort((a, b) => a.department.localeCompare(b.department) || a.designation.localeCompare(b.designation));
}

export function addJobRole(organizationId: string, input: { designation?: string; department?: string }): JobRole {
  const role = cleanRole({ designation: input.designation, department: input.department, custom: true });
  if (!role) {
    throw new Error('Enter a job role name');
  }
  const existing = listJobRoles(organizationId);
  const already = existing.find((row) => roleKey(row) === roleKey(role));
  if (already) return already;
  const store = readCustomStore();
  store[organizationId] = [...(store[organizationId] || []), role];
  writeCustomStore(store);
  return role;
}

export function matchDepartmentId(
  departments: { id: string; name: string }[],
  departmentName: string,
): string | null {
  const target = departmentName.trim().toLowerCase();
  if (!target) return null;
  const exact = departments.find((d) => d.name.trim().toLowerCase() === target);
  if (exact) return exact.id;
  const aliases: Record<string, string[]> = {
    'human resources': ['hr', 'human resource', 'human resources', 'people'],
    administration: ['admin', 'administration'],
    engineering: ['engineering', 'site engineer'],
    finance: ['finance', 'accounts', 'accounts & finance'],
    sales: ['sales'],
    it: ['it', 'information technology'],
  };
  const aliasHit = departments.find((d) => {
    const name = d.name.trim().toLowerCase();
    return (aliases[target] || []).some((alias) => name === alias || name.includes(alias));
  });
  return aliasHit?.id || null;
}
