'use strict';

const config = window.SUPABASE_CONFIG || {};
const configured = Boolean(config.url && config.anonKey);
const client = configured && window.supabase
  ? window.supabase.createClient(config.url, config.anonKey)
  : null;
const byId = id => document.getElementById(id);
const labels = {
  annual: 'سنوية',
  sick: 'مرضية',
  unpaid: 'بدون راتب',
  other: 'أخرى',
  pending: 'قيد المراجعة',
  approved: 'مقبول',
  rejected: 'مرفوض',
  paid: 'مصروف',
  unpaidPayroll: 'غير مصروف',
};
let session = null;
let profile = null;
let employees = [];
let attendance = [];
let payroll = [];
let leaveRequests = [];
let currentCoords = null;
let currentDistance = null;
let withinFence = false;
let clockTimer;

function showToast(message, type = 'success') {
  const item = document.createElement('div');
  item.className = `${type === 'error' ? 'bg-red-600' : type === 'warning' ? 'bg-amber-500' : 'bg-emerald-600'} rounded-xl px-4 py-3 text-sm font-bold text-white shadow-lg`;
  item.textContent = message;
  byId('toasts').append(item);
  setTimeout(() => item.remove(), 4500);
}

function showError(error) {
  console.error(error);
  const message = error?.message || 'حدث خطأ غير متوقع. حاول مرة أخرى.';
  showToast(message, 'error');
}

async function run(action) {
  try {
    await action();
  } catch (error) {
    showError(error);
  }
}

function localDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function formatDate(value) {
  if (!value) return '—';
  return new Date(`${value}T00:00:00`).toLocaleDateString('ar-SA');
}

function formatTime(value) {
  return value ? new Date(value).toLocaleTimeString('en-GB', { hour12: false }) : '—';
}

function money(value) {
  return `${Number(value || 0).toLocaleString('ar-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ر.س`;
}

function makeCell(row, value, className = 'p-3') {
  const cell = document.createElement('td');
  cell.className = className;
  cell.textContent = value ?? '';
  row.append(cell);
  return cell;
}

function emptyRow(body, message, columns) {
  const row = body.insertRow();
  const cell = makeCell(row, message, 'p-6 text-center text-slate-400');
  cell.colSpan = columns;
}

function setLoginError(message) {
  const error = byId('login-error');
  error.textContent = message;
  error.classList.toggle('hidden', !message);
}

function todayRecords() {
  return attendance.filter(record => record.work_date === localDate());
}

async function loadProfile(user) {
  const { data, error } = await client.from('profiles').select('*').eq('id', user.id).single();
  if (error) throw new Error(`تعذر تحميل ملف الحساب: ${error.message}`);
  return data;
}

async function loadEmployeeData() {
  const [attendanceResult, payrollResult, leaveResult] = await Promise.all([
    client.from('attendance').select('*').order('work_date', { ascending: false }),
    client.from('payroll').select('*').order('period', { ascending: false }),
    client.from('leave_requests').select('*').order('created_at', { ascending: false }),
  ]);
  for (const result of [attendanceResult, payrollResult, leaveResult]) {
    if (result.error) throw result.error;
  }
  attendance = attendanceResult.data;
  payroll = payrollResult.data;
  leaveRequests = leaveResult.data;
}

async function loadAdminData() {
  const [profilesResult, attendanceResult, payrollResult, leaveResult] = await Promise.all([
    client.from('profiles').select('*').eq('role', 'employee').order('full_name'),
    client.from('attendance').select('*').order('work_date', { ascending: false }),
    client.from('payroll').select('*').order('period', { ascending: false }),
    client.from('leave_requests').select('*').order('created_at', { ascending: false }),
  ]);
  for (const result of [profilesResult, attendanceResult, payrollResult, leaveResult]) {
    if (result.error) throw result.error;
  }
  employees = profilesResult.data;
  attendance = attendanceResult.data;
  payroll = payrollResult.data;
  leaveRequests = leaveResult.data;
  renderAdmin();
}

async function refreshDashboard() {
  profile = await loadProfile(session.user);
  byId('nav-name').textContent = profile.full_name;
  byId('nav-title').textContent = profile.title;
  const admin = profile.role === 'admin';
  byId('role').textContent = admin ? 'لوحة تحكم مدير النظام' : 'بوابة الموظف';
  byId('login').classList.add('hidden');
  byId('password-setup').classList.add('hidden');
  byId('app').classList.remove('hidden');
  byId('app').classList.add('flex');
  byId('admin').classList.toggle('hidden', !admin);
  byId('employee').classList.toggle('hidden', admin);
  if (admin) {
    await loadAdminData();
  } else {
    await loadEmployeeData();
    initEmployee();
  }
}

async function initialize() {
  if (!configured || !window.supabase) {
    byId('setup-warning').classList.remove('hidden');
    byId('login-submit').disabled = true;
    byId('forgot-password').disabled = true;
    return;
  }
  const params = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const authCode = params.get('code');
  const authError = params.get('error_description') || hashParams.get('error_description');
  const recoveryFlow = params.get('type') === 'recovery'
    || hashParams.get('type') === 'recovery'
    || hashParams.get('access_token')
    || authCode
    || /recovery/.test(location.hash);

  if (authError) {
    setLoginError(authError.replace(/\+/g, ' '));
  }

  if (authCode) {
    const { data, error } = await client.auth.exchangeCodeForSession(authCode);
    if (error) throw error;
    session = data.session;
  } else {
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    session = data.session;
  }

  if (!session) return;
  if (recoveryFlow || /recovery/.test(location.hash)) {
    byId('login').classList.add('hidden');
    byId('password-setup').classList.remove('hidden');
    byId('password-setup').classList.add('flex');
    return;
  }
  await refreshDashboard();
}

function initEmployee() {
  byId('emp-name').textContent = profile.full_name;
  byId('emp-title').textContent = profile.title;
  byId('emp-branch').textContent = profile.branch;
  byId('avatar').textContent = profile.full_name.trim().charAt(0);
  byId('target-coords').textContent = `${Number(profile.latitude).toFixed(4)}, ${Number(profile.longitude).toFixed(4)}`;
  byId('radius').textContent = profile.allowed_radius;
  const updateClock = () => {
    const now = new Date();
    byId('clock').textContent = now.toLocaleTimeString('en-GB', { hour12: false });
    byId('today-date').textContent = now.toLocaleDateString('ar-SA', {
      weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    });
  };
  clearInterval(clockTimer);
  updateClock();
  clockTimer = setInterval(updateClock, 1000);
  renderEmployeeAttendance();
  renderEmployeePayroll();
  renderEmployeeLeaves();
  updateAttendanceButtons();
  locateEmployee();
}

function renderEmployeeAttendance() {
  const body = byId('my-logs');
  body.replaceChildren();
  byId('my-count').textContent = `${attendance.length} سجل`;
  if (!attendance.length) return emptyRow(body, 'لا توجد سجلات حضور مسجلة بعد.', 5);
  for (const record of attendance) {
    const row = body.insertRow();
    makeCell(row, record.work_date, 'p-3 font-mono font-bold');
    makeCell(row, formatTime(record.check_in), 'p-3 font-mono text-emerald-700');
    makeCell(row, formatTime(record.check_out), 'p-3 font-mono text-red-600');
    makeCell(row, record.check_out ? 'مكتمل' : 'حاضر', 'p-3');
    makeCell(row, `${Number(record.latitude).toFixed(4)}, ${Number(record.longitude).toFixed(4)} (${record.distance_meters}م)`, 'p-3 font-mono text-xs');
  }
}

function renderEmployeePayroll() {
  const body = byId('my-payroll');
  body.replaceChildren();
  const paid = payroll.filter(item => item.status === 'paid');
  const unpaid = payroll.filter(item => item.status === 'unpaid');
  byId('my-payroll-summary').replaceChildren();
  for (const [label, total, color] of [
    ['إجمالي المصروف', paid.reduce((sum, item) => sum + Number(item.net_salary), 0), 'text-emerald-700'],
    ['إجمالي غير المصروف', unpaid.reduce((sum, item) => sum + Number(item.net_salary), 0), 'text-amber-700'],
  ]) {
    const block = document.createElement('div');
    block.className = 'rounded-xl bg-slate-50 p-3';
    const title = document.createElement('span');
    title.className = 'block text-xs text-slate-500';
    title.textContent = label;
    const amount = document.createElement('b');
    amount.className = color;
    amount.textContent = money(total);
    block.append(title, amount);
    byId('my-payroll-summary').append(block);
  }
  if (!payroll.length) return emptyRow(body, 'لا توجد مسيرات رواتب مسجلة.', 4);
  for (const item of payroll) {
    const row = body.insertRow();
    makeCell(row, item.period.slice(0, 7), 'p-2 font-mono');
    makeCell(row, money(item.net_salary), 'p-2 font-bold');
    makeCell(row, item.status === 'paid' ? labels.paid : labels.unpaidPayroll, 'p-2');
    makeCell(row, item.paid_at ? new Date(item.paid_at).toLocaleDateString('ar-SA') : '—', 'p-2');
  }
}

function renderEmployeeLeaves() {
  const body = byId('my-leaves');
  body.replaceChildren();
  if (!leaveRequests.length) return emptyRow(body, 'لا توجد طلبات إجازة.', 3);
  for (const item of leaveRequests) {
    const row = body.insertRow();
    makeCell(row, labels[item.leave_type], 'p-2');
    makeCell(row, `${formatDate(item.start_date)} - ${formatDate(item.end_date)}`, 'p-2');
    makeCell(row, labels[item.status], 'p-2');
  }
}

function updateAttendanceButtons() {
  const record = attendance.find(item => item.work_date === localDate());
  byId('attendance-status').textContent = !record ? 'لم يتم التسجيل اليوم' : record.check_out ? 'تم تسجيل الحضور والانصراف' : 'تم تسجيل الحضور';
  byId('in-time').textContent = formatTime(record?.check_in);
  byId('out-time').textContent = formatTime(record?.check_out);
  byId('check-in').disabled = !withinFence || Boolean(record);
  byId('check-out').disabled = !withinFence || !record || Boolean(record.check_out);
}

function updateLocationPanel(state, message) {
  const box = byId('geo-status');
  box.className = `rounded-2xl border p-4 ${state === 'inside' ? 'border-emerald-200 bg-emerald-50' : state === 'outside' ? 'border-red-200 bg-red-50' : 'border-amber-200 bg-amber-50'}`;
  byId('geo-title').textContent = state === 'inside' ? 'داخل نطاق العمل المسموح' : state === 'outside' ? 'خارج نطاق العمل المسموح' : 'تنبيه الموقع الجغرافي';
  byId('geo-desc').textContent = message;
  byId('current-coords').textContent = currentCoords ? `${currentCoords.latitude.toFixed(4)}, ${currentCoords.longitude.toFixed(4)}` : 'غير متاح';
  byId('distance').textContent = currentDistance === null ? '—' : `${currentDistance} متر`;
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const radians = degrees => degrees * Math.PI / 180;
  const deltaLat = radians(lat2 - lat1);
  const deltaLng = radians(lng2 - lng1);
  const value = Math.sin(deltaLat / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(deltaLng / 2) ** 2;
  return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value)));
}

function locateEmployee() {
  if (!navigator.geolocation) {
    withinFence = false;
    currentCoords = null;
    currentDistance = null;
    updateLocationPanel('error', 'المتصفح لا يدعم تحديد الموقع الجغرافي.');
    updateAttendanceButtons();
    return;
  }
  byId('refresh-location').disabled = true;
  navigator.geolocation.getCurrentPosition(position => {
    byId('refresh-location').disabled = false;
    currentCoords = { latitude: position.coords.latitude, longitude: position.coords.longitude };
    currentDistance = distanceMeters(
      currentCoords.latitude, currentCoords.longitude,
      Number(profile.latitude), Number(profile.longitude),
    );
    withinFence = currentDistance <= Number(profile.allowed_radius);
    updateLocationPanel(
      withinFence ? 'inside' : 'outside',
      withinFence
        ? `موقعك داخل نطاق العمل (${profile.branch}). يمكنك تسجيل الحضور والانصراف.`
        : `أنت خارج النطاق المسموح به بمقدار ${currentDistance - Number(profile.allowed_radius)} متر تقريباً.`,
    );
    updateAttendanceButtons();
  }, error => {
    byId('refresh-location').disabled = false;
    currentCoords = null;
    currentDistance = null;
    withinFence = false;
    updateLocationPanel('error', error.code === 1
      ? 'تم رفض صلاحية الوصول للموقع. فعّل صلاحية الموقع من إعدادات المتصفح.'
      : 'تعذر الوصول إلى موقعك. تأكد من تفعيل GPS والسماح للمتصفح.');
    updateAttendanceButtons();
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 });
}

async function recordAttendance(action) {
  if (!currentCoords || !withinFence) throw new Error('تحقق من موقعك داخل الفرع قبل التسجيل.');
  const { data, error } = await client.rpc('record_attendance', {
    p_action: action,
    p_latitude: currentCoords.latitude,
    p_longitude: currentCoords.longitude,
  });
  if (error) throw error;
  const saved = Array.isArray(data) ? data[0] : data;
  const index = attendance.findIndex(item => item.id === saved.id);
  if (index === -1) attendance.unshift(saved);
  else attendance[index] = saved;
  renderEmployeeAttendance();
  updateAttendanceButtons();
  showToast(action === 'IN' ? 'تم تسجيل الحضور بنجاح.' : 'تم تسجيل الانصراف بنجاح.');
}

function renderAdmin() {
  const today = todayRecords();
  byId('stat-employees').textContent = employees.length;
  byId('stat-present').textContent = today.length;
  byId('stat-left').textContent = today.filter(item => item.check_out).length;
  byId('stat-logs').textContent = attendance.length;
  renderEmployeeList();
  populateEmployeeSelectors();
  renderAdminAttendance();
  renderAdminPayroll();
  renderAdminLeaves();
}

function populateEmployeeSelectors() {
  for (const id of ['payroll-employee', 'eos-employee']) {
    const select = byId(id);
    const previous = select.value;
    select.replaceChildren();
    for (const employee of employees) {
      const option = document.createElement('option');
      option.value = employee.id;
      option.textContent = `${employee.full_name} — ${employee.email}`;
      select.append(option);
    }
    if (employees.some(item => item.id === previous)) select.value = previous;
  }
}

function editEmployee(employee) {
  const fields = [
    ['اسم الفرع', 'branch', employee.branch],
    ['خط العرض', 'latitude', employee.latitude],
    ['خط الطول', 'longitude', employee.longitude],
    ['النطاق بالمتر', 'allowed_radius', employee.allowed_radius],
    ['الراتب الأساسي (ر.س)', 'base_salary', employee.base_salary],
    ['بدل السكن (ر.س)', 'housing_allowance', employee.housing_allowance],
    ['بدل النقل (ر.س)', 'transport_allowance', employee.transport_allowance],
  ];
  const changes = {};
  for (const [label, key, current] of fields) {
    const value = prompt(label, current);
    if (value === null) return;
    changes[key] = key === 'branch' ? value.trim() : Number(value);
  }
  if (!changes.branch || !Number.isFinite(changes.latitude) || changes.latitude < -90 || changes.latitude > 90
    || !Number.isFinite(changes.longitude) || changes.longitude < -180 || changes.longitude > 180
    || !Number.isInteger(changes.allowed_radius) || changes.allowed_radius < 10 || changes.allowed_radius > 10000
    || ['base_salary', 'housing_allowance', 'transport_allowance'].some(key => !Number.isFinite(changes[key]) || changes[key] < 0)) {
    throw new Error('تحقق من اسم الفرع والإحداثيات والنطاق وقيم الراتب.');
  }
  return changes;
}

function renderEmployeeList() {
  const body = byId('employee-list');
  body.replaceChildren();
  if (!employees.length) return emptyRow(body, 'لا يوجد موظفون مسجلون.', 5);
  for (const employee of employees) {
    const row = body.insertRow();
    const name = makeCell(row, '', 'p-3');
    const strong = document.createElement('b');
    strong.textContent = employee.full_name;
    const title = document.createElement('div');
    title.className = 'text-xs text-slate-500';
    title.textContent = `${employee.title} — ${employee.email}`;
    name.append(strong, title);
    makeCell(row, money(Number(employee.base_salary) + Number(employee.housing_allowance) + Number(employee.transport_allowance)), 'p-3');
    makeCell(row, formatDate(employee.hire_date), 'p-3');
    makeCell(row, `${employee.branch} — ${Number(employee.latitude).toFixed(4)}, ${Number(employee.longitude).toFixed(4)} • ${employee.allowed_radius}م`, 'p-3 text-xs');
    const actionCell = makeCell(row, '', 'p-3');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-bold text-blue-700';
    button.textContent = 'تعديل البيانات';
    button.addEventListener('click', () => run(async () => {
      const changes = editEmployee(employee);
      if (!changes) return;
      const { error } = await client.from('profiles').update(changes).eq('id', employee.id);
      if (error) throw error;
      showToast('تم تحديث بيانات الموظف.');
      await loadAdminData();
    }));
    actionCell.append(button);
  }
}

function renderAdminAttendance() {
  const query = byId('filter-name').value.trim().toLocaleLowerCase();
  const date = byId('filter-date').value;
  const matches = attendance.filter(item => {
    const employee = employees.find(person => person.id === item.employee_id);
    return (!query || employee?.full_name.toLocaleLowerCase().includes(query))
      && (!date || item.work_date === date);
  });
  const body = byId('all-logs');
  body.replaceChildren();
  if (!matches.length) return emptyRow(body, 'لا توجد سجلات مطابقة للبحث.', 5);
  for (const item of matches) {
    const row = body.insertRow();
    makeCell(row, employees.find(person => person.id === item.employee_id)?.full_name || '—', 'p-3 font-bold');
    makeCell(row, item.work_date, 'p-3 font-mono');
    makeCell(row, formatTime(item.check_in), 'p-3 font-mono text-emerald-700');
    makeCell(row, formatTime(item.check_out), 'p-3 font-mono text-red-600');
    makeCell(row, `${item.distance_meters}م (${Number(item.latitude).toFixed(4)}, ${Number(item.longitude).toFixed(4)})`, 'p-3 font-mono text-xs');
  }
}

function renderAdminPayroll() {
  const body = byId('all-payroll');
  body.replaceChildren();
  if (!payroll.length) return emptyRow(body, 'لا توجد مسيرات رواتب.', 8);
  for (const item of payroll) {
    const row = body.insertRow();
    makeCell(row, employees.find(person => person.id === item.employee_id)?.full_name || '—', 'p-3 font-bold');
    makeCell(row, item.period.slice(0, 7), 'p-3 font-mono');
    makeCell(row, money(item.base_salary), 'p-3');
    makeCell(row, money(item.allowances), 'p-3');
    makeCell(row, money(item.deductions), 'p-3');
    makeCell(row, money(item.net_salary), 'p-3 font-bold');
    makeCell(row, item.status === 'paid' ? labels.paid : labels.unpaidPayroll, 'p-3');
    const actionCell = makeCell(row, '', 'p-3');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-bold';
    button.textContent = item.status === 'paid' ? 'تسجيل كغير مصروف' : 'تسجيل الصرف';
    button.addEventListener('click', () => run(async () => {
      const status = item.status === 'paid' ? 'unpaid' : 'paid';
      const { error } = await client.from('payroll').update({ status }).eq('id', item.id);
      if (error) throw error;
      await loadAdminData();
    }));
    actionCell.append(button);
  }
}

function renderAdminLeaves() {
  const body = byId('all-leaves');
  body.replaceChildren();
  if (!leaveRequests.length) return emptyRow(body, 'لا توجد طلبات إجازة.', 6);
  for (const item of leaveRequests) {
    const row = body.insertRow();
    makeCell(row, employees.find(person => person.id === item.employee_id)?.full_name || '—', 'p-3 font-bold');
    makeCell(row, labels[item.leave_type], 'p-3');
    makeCell(row, `${formatDate(item.start_date)} - ${formatDate(item.end_date)}`, 'p-3');
    makeCell(row, item.reason || '—', 'p-3');
    makeCell(row, labels[item.status], 'p-3');
    const actions = makeCell(row, '', 'p-3');
    if (item.status !== 'pending') continue;
    for (const [status, label] of [['approved', 'قبول'], ['rejected', 'رفض']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `ml-1 rounded-lg px-3 py-1.5 text-xs font-bold ${status === 'approved' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`;
      button.textContent = label;
      button.addEventListener('click', () => run(async () => {
        const { error } = await client.from('leave_requests').update({
          status,
          reviewed_by: session.user.id,
          reviewed_at: new Date().toISOString(),
        }).eq('id', item.id).eq('status', 'pending');
        if (error) throw error;
        await loadAdminData();
      }));
      actions.append(button);
    }
  }
}

function calculateEndOfService(employee, endDate, reason) {
  const start = new Date(`${employee.hire_date}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) {
    throw new Error('تاريخ آخر يوم عمل يجب أن يكون بعد تاريخ التوظيف.');
  }
  const anniversary = year => {
    const month = start.getUTCMonth();
    const day = Math.min(start.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
    return Date.UTC(year, month, day);
  };
  let completedYears = end.getUTCFullYear() - start.getUTCFullYear();
  if (anniversary(start.getUTCFullYear() + completedYears) > end.getTime()) completedYears--;
  const lastAnniversary = anniversary(start.getUTCFullYear() + completedYears);
  const nextAnniversary = anniversary(start.getUTCFullYear() + completedYears + 1);
  const years = completedYears + (end.getTime() - lastAnniversary) / (nextAnniversary - lastAnniversary);
  const lastWage = Number(employee.base_salary) + Number(employee.housing_allowance) + Number(employee.transport_allowance);
  let award = lastWage * (Math.min(years, 5) * 0.5 + Math.max(years - 5, 0));
  if (reason === 'resignation') {
    const fraction = years < 2 ? 0 : years < 5 ? 1 / 3 : years < 10 ? 2 / 3 : 1;
    award *= fraction;
  }
  return { years, lastWage, award };
}

function setupAdminTab() {
  const tabs = [...document.querySelectorAll('.admin-tab')];
  const panels = [...document.querySelectorAll('.admin-panel')];
  for (const button of tabs) {
    button.addEventListener('click', () => {
      for (const panel of panels) panel.classList.toggle('hidden', panel.id !== `${button.dataset.tab}-tab`);
      for (const tab of tabs) {
        const active = tab === button;
        tab.className = `admin-tab rounded-xl px-4 py-2 text-sm font-bold ${active ? 'bg-slate-900 text-white' : 'border bg-white'}`;
      }
    });
  }
}

byId('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  setLoginError('');
  try {
    const { data, error } = await client.auth.signInWithPassword({
      email: byId('login-email').value.trim(),
      password: byId('login-password').value,
    });
    if (error) throw error;
    session = data.session;
    setLoginError('');
    await refreshDashboard();
  } catch (error) {
    console.error(error);
    setLoginError(error.message || 'تعذر تسجيل الدخول. تحقق من بياناتك وحاول مجدداً.');
  }
});

byId('forgot-password').addEventListener('click', () => run(async () => {
  const email = byId('login-email').value.trim();
  if (!email) throw new Error('أدخل بريدك الإلكتروني أولاً.');
  const { error } = await client.auth.resetPasswordForEmail(email, {
    redirectTo: 'https://samarent.github.io/attenfance-app/',
  });
  if (error) throw error;
  showToast('إذا كان البريد مسجلاً، فسيصلك رابط إعادة تعيين كلمة المرور.');
}));

byId('password-setup-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    if (!session) throw new Error('انتهت صلاحية رابط التعيين. اطلب رابطاً جديداً.');
    const { error } = await client.auth.updateUser({ password: byId('new-login-password').value });
    if (error) throw error;
    history.replaceState(null, '', location.pathname);
    await refreshDashboard();
    showToast('تم حفظ كلمة المرور.');
  });
});

byId('logout').addEventListener('click', () => run(async () => {
  const { error } = await client.auth.signOut();
  if (error) throw error;
  session = null;
  profile = null;
  clearInterval(clockTimer);
  byId('app').classList.add('hidden');
  byId('app').classList.remove('flex');
  byId('login').classList.remove('hidden');
  byId('login-password').value = '';
  currentCoords = null;
  withinFence = false;
}));

byId('refresh-location').addEventListener('click', locateEmployee);
byId('check-in').addEventListener('click', () => run(() => recordAttendance('IN')));
byId('check-out').addEventListener('click', () => run(() => recordAttendance('OUT')));

byId('leave-request-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const start = byId('leave-start').value;
    const end = byId('leave-end').value;
    if (end < start || start < localDate()) throw new Error('اختر فترة إجازة صحيحة تبدأ اليوم أو بعده.');
    const { error } = await client.from('leave_requests').insert({
      employee_id: profile.id,
      leave_type: byId('leave-type').value,
      start_date: start,
      end_date: end,
      reason: byId('leave-reason').value.trim(),
      status: 'pending',
    });
    if (error) throw error;
    event.target.reset();
    await loadEmployeeData();
    renderEmployeeLeaves();
    showToast('تم إرسال طلب الإجازة للإدارة.');
  });
});

byId('add-employee').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const numberValue = id => Number(byId(id).value);
    const payload = {
      email: byId('new-email').value.trim(),
      full_name: byId('new-name').value.trim(),
      title: byId('new-title').value.trim(),
      phone: byId('new-phone').value.trim(),
      branch: byId('new-branch').value.trim(),
      hire_date: byId('new-hire-date').value,
      base_salary: numberValue('new-base-salary'),
      housing_allowance: numberValue('new-housing'),
      transport_allowance: numberValue('new-transport'),
      allowed_radius: numberValue('new-radius'),
      latitude: numberValue('new-lat'),
      longitude: numberValue('new-lng'),
    };
    const { error } = await client.functions.invoke('create-employee', { body: payload });
    if (error) throw error;
    event.target.reset();
    byId('new-branch').value = 'المقر الرئيسي - جدة';
    byId('new-radius').value = '200';
    byId('new-base-salary').value = '0';
    byId('new-housing').value = '0';
    byId('new-transport').value = '0';
    byId('new-lat').value = '21.6085';
    byId('new-lng').value = '39.1982';
    byId('new-hire-date').value = localDate();
    await loadAdminData();
    showToast('تم إنشاء الحساب وإرسال دعوة تفعيل إلى البريد المدخل.');
  });
});

byId('use-location').addEventListener('click', () => {
  if (!navigator.geolocation) return showToast('المتصفح لا يدعم تحديد الموقع.', 'error');
  navigator.geolocation.getCurrentPosition(position => {
    byId('new-lat').value = position.coords.latitude.toFixed(6);
    byId('new-lng').value = position.coords.longitude.toFixed(6);
    showToast('تم جلب موقعك الحالي.');
  }, () => showToast('تعذر جلب الموقع. تحقق من صلاحية GPS.', 'warning'), { enableHighAccuracy: true, timeout: 10000 });
});

byId('filter-name').addEventListener('input', renderAdminAttendance);
byId('filter-date').addEventListener('change', renderAdminAttendance);

byId('payroll-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const employeeId = byId('payroll-employee').value;
    const period = byId('payroll-period').value;
    const baseSalary = Number(byId('payroll-base').value);
    const allowances = Number(byId('payroll-allowances').value);
    const deductions = Number(byId('payroll-deductions').value);
    if (!employeeId || !period || [baseSalary, allowances, deductions].some(value => !Number.isFinite(value) || value < 0)
      || deductions > baseSalary + allowances) throw new Error('تحقق من الشهر ومبالغ المسير؛ لا يمكن أن تتجاوز الخصومات إجمالي المستحق.');
    const paid = byId('payroll-paid').checked;
    const { error } = await client.from('payroll').upsert({
      employee_id: employeeId,
      period: `${period}-01`,
      base_salary: baseSalary,
      allowances,
      deductions,
      status: paid ? 'paid' : 'unpaid',
    }, { onConflict: 'employee_id,period' });
    if (error) throw error;
    byId('payroll-paid').checked = false;
    byId('payroll-deductions').value = '0';
    byId('payroll-allowances').value = '0';
    await loadAdminData();
    showToast('تم حفظ مسير الرواتب.');
  });
});

byId('eos-form').addEventListener('submit', event => {
  event.preventDefault();
  try {
    const employee = employees.find(item => item.id === byId('eos-employee').value);
    if (!employee) throw new Error('لا يوجد موظف محدد.');
    const result = calculateEndOfService(employee, byId('eos-date').value, byId('eos-reason').value);
    const box = byId('eos-result');
    box.textContent = `مدة الخدمة التقديرية: ${result.years.toFixed(2)} سنة. الأجر الشهري الأخير: ${money(result.lastWage)}. مكافأة نهاية الخدمة التقديرية: ${money(result.award)}.`;
    box.classList.remove('hidden');
  } catch (error) {
    showError(error);
  }
});

byId('payroll-employee').addEventListener('change', () => {
  const employee = employees.find(item => item.id === byId('payroll-employee').value);
  if (!employee) return;
  byId('payroll-base').value = employee.base_salary;
  byId('payroll-allowances').value = Number(employee.housing_allowance) + Number(employee.transport_allowance);
});

byId('export-csv').addEventListener('click', () => {
  const headers = ['اسم الموظف', 'التاريخ', 'وقت الحضور', 'وقت الانصراف', 'المسافة (متر)', 'خط العرض', 'خط الطول'];
  const quote = value => `"${String(value ?? '').replaceAll('"', '""')}"`;
  const rows = attendance.map(item => [
    employees.find(person => person.id === item.employee_id)?.full_name || '',
    item.work_date, item.check_in, item.check_out, item.distance_meters, item.latitude, item.longitude,
  ]);
  const content = '\uFEFF' + [headers, ...rows].map(row => row.map(quote).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `attendance_report_${localDate()}.csv`;
  link.click();
  URL.revokeObjectURL(url);
});

byId('add-employee').querySelector('#new-hire-date').value = localDate();
byId('eos-date').value = localDate();
byId('payroll-period').value = localDate().slice(0, 7);
setupAdminTab();
run(initialize);

if (client) {
  client.auth.onAuthStateChange((_event, nextSession) => {
    if (!nextSession) return;
    session = nextSession;
  });
}
