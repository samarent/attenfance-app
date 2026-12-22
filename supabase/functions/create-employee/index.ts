import { createClient } from "npm:@supabase/supabase-js@2";

const appUrl = Deno.env.get("PUBLIC_APP_URL") ?? "";
const appOrigin = appUrl ? new URL(appUrl).origin : "";
const corsHeaders = {
  "Access-Control-Allow-Origin": appOrigin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: corsHeaders });
  }

  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return Response.json({ error: "Authentication required" }, { status: 401, headers: corsHeaders });
  }

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceRoleKey || !appUrl) {
    console.error("Missing required create-employee function secrets");
    return Response.json({ error: "Server is not configured" }, { status: 500, headers: corsHeaders });
  }

  const callerClient = createClient(url, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user: caller }, error: authError } = await callerClient.auth.getUser();
  if (authError || !caller) {
    return Response.json({ error: "Invalid session" }, { status: 401, headers: corsHeaders });
  }

  const adminClient = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: callerProfile, error: profileError } = await adminClient
    .from("profiles").select("role").eq("id", caller.id).single();
  if (profileError || callerProfile?.role !== "admin") {
    return Response.json({ error: "Administrator access required" }, { status: 403, headers: corsHeaders });
  }

  let input: Record<string, unknown>;
  try {
    input = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: corsHeaders });
  }

  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const fullName = typeof input.full_name === "string" ? input.full_name.trim() : "";
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const branch = typeof input.branch === "string" ? input.branch.trim() : "";
  const phone = typeof input.phone === "string" ? input.phone.trim() : "";
  const latitude = Number(input.latitude);
  const longitude = Number(input.longitude);
  const allowedRadius = Number(input.allowed_radius);
  const baseSalary = Number(input.base_salary);
  const housingAllowance = Number(input.housing_allowance);
  const transportAllowance = Number(input.transport_allowance);
  const hireDate = typeof input.hire_date === "string" ? input.hire_date : "";
  const parsedHireDate = new Date(`${hireDate}T00:00:00.000Z`);
  const validHireDate = /^\d{4}-\d{2}-\d{2}$/.test(hireDate)
    && Number.isFinite(parsedHireDate.getTime())
    && parsedHireDate.toISOString().slice(0, 10) === hireDate;

  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !fullName || !title || !branch
    || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    || !Number.isInteger(allowedRadius) || allowedRadius < 10 || allowedRadius > 10000
    || !Number.isFinite(baseSalary) || baseSalary < 0
    || !Number.isFinite(housingAllowance) || housingAllowance < 0
    || !Number.isFinite(transportAllowance) || transportAllowance < 0
    || !validHireDate
  ) {
    return Response.json({ error: "Invalid employee information" }, { status: 400, headers: corsHeaders });
  }

  const { data: invited, error: inviteError } = await adminClient.auth.admin.inviteUserByEmail(email, {
    data: { full_name: fullName },
    redirectTo: appUrl,
  });
  if (inviteError || !invited.user) {
    console.error("Employee invitation failed", inviteError?.message);
    return Response.json({ error: inviteError?.message ?? "Invitation failed" }, { status: 400, headers: corsHeaders });
  }

  const { error: updateError } = await adminClient.from("profiles").upsert({
    id: invited.user.id,
    email,
    full_name: fullName,
    title,
    role: "employee",
    phone: phone || null,
    branch,
    latitude,
    longitude,
    allowed_radius: allowedRadius,
    base_salary: baseSalary,
    housing_allowance: housingAllowance,
    transport_allowance: transportAllowance,
    hire_date: hireDate,
  });
  if (updateError) {
    console.error("Employee profile creation failed", updateError.message);
    const { error: rollbackError } = await adminClient.auth.admin.deleteUser(invited.user.id);
    if (rollbackError) console.error("Could not roll back invited employee", rollbackError.message);
    return Response.json({ error: "Could not save employee profile" }, { status: 500, headers: corsHeaders });
  }

  return Response.json({ id: invited.user.id, email }, { status: 201, headers: corsHeaders });
});
