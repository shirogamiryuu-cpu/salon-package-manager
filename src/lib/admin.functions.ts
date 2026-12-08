// SPA wrappers around the admin-api edge function.
// Call shape matches the previous TanStack Start server-fn API
// (`fn({ data: {...} })`) so route files don't need to change.
import { callAdminApi } from "./admin-api";
import { supabase } from "@/integrations/supabase/client";
import { normalizeMyanmarPhone } from "./utils";

type Arg<T> = { data: T } | undefined;
const payload = <T>(a: Arg<T>): T => a?.data ?? ({} as T);

export const adminListCustomers = (_a?: Arg<undefined>) => callAdminApi("adminListCustomers");

export const adminGetCustomer = (a: { data: { id: string } }) =>
  callAdminApi("adminGetCustomer", payload(a));

export const assignPackage = (a: {
  data: {
    customerId: string;
    packageId: string;
    variantId?: string | null;
    sessions?: number;
    depositAmount?: number;
    totalPrice?: number;
    warrantyYears?: number;
    purchaseDate?: string;
    warrantyExpiresAt?: string;
    soldByStaffIds?: string[];
  };
}) => callAdminApi("assignPackage", payload(a));

export const deleteCustomerPackage = (a: { data: { customerPackageId: string } }) =>
  callAdminApi("deleteCustomerPackage", payload(a));

export const adminAddSessions = (a: {
  data: {
    customerPackageId: string;
    sessions: number;
    depositAmount?: number;
    addedPrice?: number;
    warrantyYears?: number;
  };
}) => callAdminApi("adminAddSessions", payload(a));

export const setDepositAmount = (a: { data: { customerPackageId: string; amount: number } }) =>
  callAdminApi("setDepositAmount", payload(a));

export const addDepositAmount = (a: { data: { customerPackageId: string; amount: number } }) =>
  callAdminApi("addDepositAmount", payload(a));

export const useSession = async (a: {
  data: {
    customerPackageId: string;
    staffIds?: string[];
    variantId?: string | null;
    manualPrice?: number | null;
    skipApproval?: boolean;
    sessionDate?: string;
  };
}) => {
  const d = payload(a);
  if (!d.sessionDate) {
    return callAdminApi("useSession", d);
  }

  const parsed = new Date(d.sessionDate);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Session date is invalid");
  }
  if (parsed.getTime() > Date.now() + 60_000) {
    throw new Error("Session date cannot be in the future");
  }
  const usedAt = parsed.toISOString();

  const { data: userData } = await supabase.auth.getUser();
  const adminId = userData.user?.id;
  if (!adminId) {
    throw new Error("Not authenticated");
  }

  const { data: cp, error: cpErr } = await supabase
    .from("customer_packages")
    .select(
      "id, customer_id, package_id, variant_id, sessions_remaining, total_sessions, deposit_amount, total_price, packages(id, price, total_sessions)",
    )
    .eq("id", d.customerPackageId)
    .maybeSingle();
  if (cpErr || !cp) {
    throw new Error(cpErr?.message ?? "Package not found");
  }
  if (cp.sessions_remaining <= 0) {
    throw new Error("No sessions left");
  }

  const used = (cp.total_sessions ?? 0) - (cp.sessions_remaining ?? 0);
  const unit = cp.total_sessions > 0 ? Number(cp.total_price ?? 0) / cp.total_sessions : 0;
  let mp: number | null = null;
  if (d.manualPrice !== undefined && d.manualPrice !== null) {
    const n = Number(d.manualPrice);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error("Manual price must be a non-negative number");
    }
    mp = Math.round(n * 100) / 100;
  }
  const thisNeed = mp !== null ? mp : unit;
  if (Number(cp.deposit_amount ?? 0) + 0.005 < unit * used + thisNeed) {
    throw new Error("Deposit exhausted — collect more deposit before deducting another session");
  }

  let variantLabel: string | null = null;
  let resolvedVariantId: string | null = null;
  let variantPrice: number | null = null;
  if (d.variantId) {
    const { data: v, error: vErr } = await supabase
      .from("package_variants")
      .select("id, label, price, package_id")
      .eq("id", d.variantId)
      .maybeSingle();
    if (vErr || !v) {
      throw new Error("Variant not found");
    }
    if (v.package_id !== cp.package_id) {
      throw new Error("Variant does not belong to this package");
    }
    resolvedVariantId = v.id;
    variantLabel = v.label;
    variantPrice = Number(v.price);
  }

  const pkgRow = Array.isArray(cp.packages) ? cp.packages[0] : cp.packages;
  const pkgPrice = Number(pkgRow?.price ?? 0);
  const basePrice =
    variantPrice !== null ? variantPrice : pkgPrice > 0 ? pkgPrice : Math.round(unit * 100) / 100;
  const priceApplied = mp !== null ? mp : basePrice;

  const { data: log, error: lErr } = await supabase
    .from("usage_logs")
    .insert({
      customer_package_id: d.customerPackageId,
      admin_id: adminId,
      variant_id: resolvedVariantId,
      variant_label: variantLabel,
      price_applied: priceApplied,
      used_at: usedAt,
    })
    .select("id")
    .single();
  if (lErr || !log) {
    throw new Error(lErr?.message ?? "Failed to record session");
  }

  const { error: uErr } = await supabase
    .from("customer_packages")
    .update({ sessions_remaining: cp.sessions_remaining - 1 })
    .eq("id", d.customerPackageId);
  if (uErr) {
    throw new Error(uErr.message);
  }

  const staffArr = Array.isArray(d.staffIds)
    ? [...new Set(d.staffIds.filter((s): s is string => typeof s === "string" && s.length > 0))]
    : [];

  if (staffArr.length > 0) {
    const { data: roleRows } = await supabase
      .from("user_roles")
      .select("user_id, role")
      .in("role", ["staff", "stylist"])
      .in("user_id", staffArr);

    const rolesByUser = new Map<string, Set<"staff" | "stylist">>();
    for (const r of roleRows ?? []) {
      if (r.role === "staff" || r.role === "stylist") {
        const set = rolesByUser.get(r.user_id) ?? new Set<"staff" | "stylist">();
        set.add(r.role);
        rolesByUser.set(r.user_id, set);
      }
    }

    const validStaffIds = staffArr.filter((sid) => rolesByUser.has(sid));
    if (validStaffIds.length > 0) {
      await supabase
        .from("session_staff")
        .insert(validStaffIds.map((staff_user_id) => ({ usage_log_id: log.id, staff_user_id })));

      if (cp.package_id) {
        const [{ data: settingsRows }, { data: rulesRows }] = await Promise.all([
          supabase
            .from("app_settings")
            .select("key, value")
            .in("key", ["default_staff_commission_pct", "default_stylist_commission_pct"]),
          supabase
            .from("commission_rules")
            .select("id, package_id, staff_role, commission_type, commission_value, priority, created_at")
            .eq("is_active", true),
        ]);

        let staffDefault = 3;
        let stylistDefault = 7;
        for (const s of settingsRows ?? []) {
          const num = Number(s.value);
          if (s.key === "default_staff_commission_pct" && Number.isFinite(num)) {
            staffDefault = num;
          }
          if (s.key === "default_stylist_commission_pct" && Number.isFinite(num)) {
            stylistDefault = num;
          }
        }

        const revenue =
          priceApplied > 0
            ? priceApplied
            : unit > 0
              ? Math.round(unit * 100) / 100
              : basePrice;

        const allRules = rulesRows ?? [];
        const commissionRows = validStaffIds.map((staff_user_id) => {
          const userRoles = rolesByUser.get(staff_user_id);
          const staffRole: "staff" | "stylist" = userRoles?.has("stylist") ? "stylist" : "staff";
          const matching = allRules
            .filter(
              (rule) =>
                (rule.package_id === cp.package_id || rule.package_id === null) &&
                (rule.staff_role === staffRole || rule.staff_role === null),
            )
            .sort((ra, rb) => {
              const pkgDiff =
                Number(rb.package_id === cp.package_id) - Number(ra.package_id === cp.package_id);
              if (pkgDiff !== 0) return pkgDiff;
              const roleDiff =
                Number(rb.staff_role === staffRole) - Number(ra.staff_role === staffRole);
              if (roleDiff !== 0) return roleDiff;
              if (rb.priority !== ra.priority) return rb.priority - ra.priority;
              return new Date(rb.created_at).getTime() - new Date(ra.created_at).getTime();
            });

          const bestRule = matching[0];
          if (!bestRule) {
            const pct = staffRole === "stylist" ? stylistDefault : staffDefault;
            const amount = Math.round(((revenue * pct) / 100) * 100) / 100;
            return {
              staff_user_id,
              usage_log_id: log.id,
              package_id: cp.package_id,
              commission_rule_id: null,
              session_revenue: revenue,
              commission_amount: amount,
              commission_type: "percentage",
              commission_value: pct,
              earned_at: usedAt,
            };
          }

          const amount =
            bestRule.commission_type === "flat"
              ? Number(bestRule.commission_value)
              : Math.round(((revenue * Number(bestRule.commission_value)) / 100) * 100) / 100;

          return {
            staff_user_id,
            usage_log_id: log.id,
            package_id: cp.package_id,
            commission_rule_id: bestRule.id,
            session_revenue: revenue,
            commission_amount: amount,
            commission_type: bestRule.commission_type,
            commission_value: Number(bestRule.commission_value),
            earned_at: usedAt,
          };
        });

        await supabase.from("commission_entries").insert(commissionRows);
      }
    }
  }

  return {
    ok: true,
    pending: false,
    approvedByAdmin: true,
    remaining: cp.sessions_remaining - 1,
  };
};

export const customerListPendingRequests = (_a?: Arg<undefined>) =>
  callAdminApi("customerListPendingRequests");

export const respondSessionRequest = (a: { data: { requestId: string; approve: boolean } }) =>
  callAdminApi("respondSessionRequest", payload(a));

export const adminListStaff = (_a?: Arg<undefined>) => callAdminApi("adminListStaff");

export const adminCreateStaff = (a: {
  data: {
    name: string;
    category?: "staff" | "stylist";
    phone?: string;
    email?: string;
    password?: string;
  };
}) => {
  const d = { ...payload(a) };
  if (!d.email || !d.email.trim()) {
    const randomHex = Math.random().toString(36).slice(2, 10);
    d.email = `staff_${Date.now()}_${randomHex}@internal.local`;
  }
  return callAdminApi("adminCreateStaff", d);
};

export const adminUpdateStaff = (a: {
  data: {
    userId: string;
    name?: string;
    category?: "staff" | "stylist";
    phone?: string;
    email?: string;
  };
}) => callAdminApi("adminUpdateStaff", payload(a));

export const adminDeleteStaff = async (a: { data: { userId: string } }) => {
  try {
    return await callAdminApi("adminDeleteStaff", payload(a));
  } catch (err: any) {
    if (err?.message?.includes("Unknown action")) {
      return await callAdminApi("adminRemoveStaffRole", payload(a));
    }
    throw err;
  }
};

export const adminCreateCustomer = async (a: {
  data: { email?: string; phone?: string; name?: string; password?: string };
}) => {
  const d = { ...payload(a) };
  const rawPhone = (d.phone ?? "").trim();
  const cleanPhone = rawPhone ? normalizeMyanmarPhone(rawPhone) : null;
  const digits = cleanPhone ? cleanPhone.replace(/[^0-9]/g, "") : "";

  // Check duplicate phone locally before calling to give clear feedback
  if (cleanPhone) {
    const { data: existing } = await supabase
      .from("profiles")
      .select("id, phone")
      .not("phone", "is", null);
    const dup = (existing ?? []).some((p: any) => normalizeMyanmarPhone(p.phone) === cleanPhone);
    if (dup) throw new Error("A customer with this phone number already exists");
  }

  // Synthesize internal email placeholder for GoTrue
  const finalEmail =
    d.email?.trim() ||
    (digits ? `phone_${digits}@placeholder.local` : `cust_${Date.now()}@placeholder.local`);

  // We deliberately omit `phone` from the payload sent to adminCreateCustomer action
  // because the deployed edge function in the cloud passes phone to auth.admin.createUser(),
  // which causes Supabase GoTrue to throw "Invalid phone number format (E.164 required)".
  const res = await callAdminApi<{ ok: boolean; id: string; tempPassword?: string }>(
    "adminCreateCustomer",
    {
      name: d.name?.trim() || undefined,
      email: finalEmail,
      password: d.password,
    },
  );

  // Directly persist the local 09 phone format to the customer's profile
  if (res?.id && cleanPhone) {
    const { error: pErr } = await supabase
      .from("profiles")
      .update({ phone: cleanPhone })
      .eq("id", res.id);
    if (pErr) console.warn("Failed to patch profile phone:", pErr.message);
  }

  return res;
};

export const adminDeleteCustomer = (a: { data: { customerId: string } }) =>
  callAdminApi("adminDeleteCustomer", payload(a));

export const adminPromoteToStaff = (a: { data: { userId: string } }) =>
  callAdminApi("adminPromoteToStaff", payload(a));

export const adminRemoveStaffRole = (a: { data: { userId: string } }) =>
  callAdminApi("adminRemoveStaffRole", payload(a));

export const adminSetStaffCategory = (a: {
  data: { userId: string; category: "staff" | "stylist" };
}) => callAdminApi("adminSetStaffCategory", payload(a));

export const staffListMySessions = (_a?: Arg<undefined>) => callAdminApi("staffListMySessions");

export const staffDashboard = (_a?: Arg<undefined>) => callAdminApi("staffDashboard");

export const adminCreateAdmin = (a: { data: { email: string; password: string; name?: string } }) =>
  callAdminApi("adminCreateAdmin", payload(a));

export const adminListAdmins = (_a?: Arg<undefined>) => callAdminApi("adminListAdmins");

export const adminResetPassword = (a: { data: { userId: string; password: string } }) =>
  callAdminApi("adminResetPassword", payload(a));

export const adminListHistory = (a: {
  data: {
    customerId?: string;
    staffId?: string;
    packageId?: string;
    from?: string;
    to?: string;
  };
}) => callAdminApi("adminListHistory", payload(a));

export const customerListMyHistory = (_a?: Arg<undefined>) => callAdminApi("customerListMyHistory");

export const staffListMyHistory = (_a?: Arg<undefined>) => callAdminApi("staffListMyHistory");
