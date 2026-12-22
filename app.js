(function () {
  "use strict";

  const STORAGE_KEY = "meuFinanceiro.v1";
  const MIGRATION_KEY = STORAGE_KEY + ".supabase-migration";
  const expenseCategories = ["Moradia", "Alimentação", "Combustível", "Carro", "Faculdade", "Assinaturas", "Lazer", "Compras pessoais", "Saúde", "Cartão de crédito", "Outros"];
  const incomeCategories = ["Salário principal", "Renda extra", "Serviços por fora", "Vendas", "Comissões", "Outros recebimentos"];
  const categoryColors = ["#72b994", "#91c6a9", "#a8d1bd", "#6e9b88", "#e5bd72", "#e79286", "#be9cc8", "#7ea1d1", "#d6819a", "#83b4bf", "#b8c0bc"];
  const pageNames = { dashboard: "Meu financeiro", transactions: "Lançamentos", planning: "Planejamento", reports: "Relatórios", reserves: "Minhas reservas", goals: "Metas financeiras", accounts: "Cartões e contas" };
  const currentDate = new Date();
  let selectedMonth = monthKey(currentDate);
  let currentPage = "dashboard";
  let searchQuery = "";

  function monthKey(date) { return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0"); }
  function localDateKey(date) { return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0"); }
  function monthDate(key) { const parts = key.split("-").map(Number); return new Date(parts[0], parts[1] - 1, 1); }
  function monthLabel(key, long) { return new Intl.DateTimeFormat("pt-BR", { month: long ? "long" : "short", year: long ? "numeric" : undefined }).format(monthDate(key)); }
  function money(value) { return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(value) || 0); }
  function dateLabel(value) { if (!value) return "—"; return new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", year: "numeric" }).format(new Date(value + "T12:00:00")); }
  function uid() { return crypto.randomUUID(); }
  function escapeHtml(value) { return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]; }); }
  function emptyData() { return { transactions: [], reserves: [], reserveMoves: [], goals: [], cards: [], recurring: [], plans: {} }; }
  function loadData() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      return {
        transactions: Array.isArray(saved.transactions) ? saved.transactions : [],
        reserves: Array.isArray(saved.reserves) ? saved.reserves : [],
        reserveMoves: Array.isArray(saved.reserveMoves) ? saved.reserveMoves : [],
        goals: Array.isArray(saved.goals) ? saved.goals : [],
        cards: Array.isArray(saved.cards) ? saved.cards : [],
        recurring: Array.isArray(saved.recurring) ? saved.recurring : [],
        plans: saved.plans && typeof saved.plans === "object" ? saved.plans : {}
      };
    } catch (error) {
      console.error("Não foi possível ler os dados financeiros salvos.", error);
      return emptyData();
    }
  }
  let data = emptyData();
  let supabaseClient = null;
  let currentUser = null;
  let loadingUserId = "";
  let saveTimer = null;
  let saveQueue = Promise.resolve();
  const cloudIds = { transactions: new Set(), cards: new Set(), reserves: new Set(), reserveMoves: new Set(), goals: new Set(), recurring: new Set(), plans: new Set() };
  function setSyncStatus(label, state) {
    const status = document.getElementById("syncStatus");
    if (!status) return;
    status.textContent = label;
    status.dataset.state = state || "ready";
  }
  function showAuthView() {
    document.getElementById("appShell").hidden = true;
    document.getElementById("authView").hidden = false;
  }
  function showAppView() {
    document.getElementById("authView").hidden = true;
    document.getElementById("appShell").hidden = false;
  }
  function checkedResult(result, table) {
    if (result.error) throw new Error("Supabase (" + table + "): " + result.error.message);
    return result.data || [];
  }
  function fetchWithTimeout(input, init) {
    const controller = new AbortController();
    const originalSignal = init && init.signal;
    let abortOriginal;
    const timeoutId = window.setTimeout(function () { controller.abort(); }, 20000);
    if (originalSignal) {
      if (originalSignal.aborted) controller.abort();
      else {
        abortOriginal = function () { controller.abort(); };
        originalSignal.addEventListener("abort", abortOriginal, { once: true });
      }
    }
    const options = Object.assign({}, init || {}, { signal: controller.signal });
    return window.fetch(input, options).catch(function (error) {
      if (controller.signal.aborted && !(originalSignal && originalSignal.aborted)) {
        throw new Error("O Supabase não respondeu em 20 segundos. Verifique sua conexão e tente novamente.");
      }
      throw error;
    }).finally(function () {
      window.clearTimeout(timeoutId);
      if (originalSignal && abortOriginal) originalSignal.removeEventListener("abort", abortOriginal);
    });
  }
  function setCloudIds(rows) {
    cloudIds.transactions = new Set(rows.transactions.map(function (row) { return row.id; }));
    cloudIds.cards = new Set(rows.cards.map(function (row) { return row.id; }));
    cloudIds.reserves = new Set(rows.reserves.map(function (row) { return row.id; }));
    cloudIds.reserveMoves = new Set(rows.reserveMoves.map(function (row) { return row.id; }));
    cloudIds.goals = new Set(rows.goals.map(function (row) { return row.id; }));
    cloudIds.recurring = new Set(rows.recurring.map(function (row) { return row.id; }));
    cloudIds.plans = new Set(rows.plans.map(function (row) { return row.id; }));
  }
  async function loadCloudData() {
    const results = await Promise.all([
      supabaseClient.from("transactions").select("*"),
      supabaseClient.from("cards").select("*"),
      supabaseClient.from("reserve_boxes").select("*"),
      supabaseClient.from("reserve_movements").select("*"),
      supabaseClient.from("financial_goals").select("*"),
      supabaseClient.from("monthly_plans").select("*"),
      supabaseClient.from("recurring_bills").select("*")
    ]);
    const transactions = checkedResult(results[0], "transactions").map(function (row) {
      return { id: row.id, type: row.type, description: row.description, amount: Number(row.amount), category: row.category, source: row.source || "", date: row.transaction_date, month: row.reference_month.slice(0, 7), status: row.status, payment: row.payment_method || "", fixed: row.expense_kind || "variable", installments: row.installments, cardId: row.card_id || "", recurrence: row.recurrence || "", notes: row.notes || "" };
    });
    const cards = checkedResult(results[1], "cards").map(function (row) {
      return { id: row.id, name: row.name, limit: Number(row.credit_limit), used: Number(row.used_limit), invoiceAmount: Number(row.invoice_amount), invoiceStatus: row.invoice_status, closingDay: row.closing_day || "", dueDay: row.due_day || "" };
    });
    const reserves = checkedResult(results[2], "reserve_boxes").map(function (row) {
      return { id: row.id, name: row.name, kind: row.kind, target: Number(row.target_amount), balance: 0, monthly: Number(row.monthly_contribution), deadline: row.deadline || "", emoji: row.kind === "investment" ? "↗" : "◉" };
    });
    const reserveMoves = checkedResult(results[3], "reserve_movements").map(function (row) {
      return { id: row.id, reserveId: row.reserve_id, type: row.movement_type, amount: Number(row.amount), date: row.movement_date, notes: row.notes || "" };
    });
    reserveMoves.forEach(function (move) {
      const reserve = reserves.find(function (item) { return item.id === move.reserveId; });
      if (reserve) reserve.balance += move.type === "deposit" ? move.amount : -move.amount;
    });
    const goals = checkedResult(results[4], "financial_goals").map(function (row) {
      return { id: row.id, name: row.name, category: row.category || "Pessoal", target: Number(row.target_amount), current: Number(row.current_amount), monthly: Number(row.monthly_contribution), deadline: row.deadline || "", emoji: "◎" };
    });
    const plans = {};
    checkedResult(results[5], "monthly_plans").forEach(function (row) {
      plans[row.reference_month.slice(0, 7)] = { id: row.id, salary: String(row.expected_salary), extra: String(row.expected_extra_income), expensePlan: String(row.expected_expenses), reservePlan: String(row.planned_reserves), savingsGoal: String(row.savings_goal) };
    });
    const recurring = checkedResult(results[6], "recurring_bills").map(function (row) {
      return { id: row.id, name: row.name, amount: Number(row.amount), category: row.category || "", dueDay: row.due_day || "", active: row.is_active };
    });
    setCloudIds({ transactions: transactions, cards: cards, reserves: reserves, reserveMoves: reserveMoves, goals: goals, plans: Object.keys(plans).map(function (key) { return plans[key]; }), recurring: recurring });
    data = { transactions: transactions, cards: cards, reserves: reserves, reserveMoves: reserveMoves, goals: goals, plans: plans, recurring: recurring };
  }
  function cloudRows() {
    const userId = currentUser.id;
    Object.keys(data.plans).forEach(function (key) { if (!data.plans[key].id) data.plans[key].id = uid(); });
    return {
      cards: data.cards.map(function (card) { return { id: card.id, user_id: userId, name: card.name, credit_limit: card.limit, used_limit: card.used, invoice_amount: card.invoiceAmount, invoice_status: card.invoiceStatus || "open", closing_day: card.closingDay || null, due_day: card.dueDay || null }; }),
      reserves: data.reserves.map(function (reserve) { return { id: reserve.id, user_id: userId, name: reserve.name, kind: reserve.kind, target_amount: reserve.target, monthly_contribution: reserve.monthly, deadline: reserve.deadline || null }; }),
      transactions: data.transactions.map(function (tx) { return { id: tx.id, user_id: userId, card_id: tx.cardId || null, description: tx.description, amount: tx.amount, type: tx.type, category: tx.category, source: tx.source || null, transaction_date: tx.date, status: tx.status, payment_method: tx.payment || null, expense_kind: tx.type === "expense" ? tx.fixed || "variable" : null, recurrence: tx.recurrence || null, installments: tx.installments || 1, notes: tx.notes || null }; }),
      reserveMoves: data.reserveMoves.map(function (move) { return { id: move.id, user_id: userId, reserve_id: move.reserveId, movement_type: move.type, amount: move.amount, movement_date: move.date, notes: move.notes || null }; }),
      goals: data.goals.map(function (goal) { return { id: goal.id, user_id: userId, name: goal.name, category: goal.category || null, target_amount: goal.target, current_amount: goal.current, monthly_contribution: goal.monthly, deadline: goal.deadline || null }; }),
      plans: Object.keys(data.plans).map(function (key) { const plan = data.plans[key]; return { id: plan.id, user_id: userId, reference_month: key + "-01", expected_salary: Number(plan.salary || 0), expected_extra_income: Number(plan.extra || 0), expected_expenses: Number(plan.expensePlan || 0), planned_reserves: Number(plan.reservePlan || 0), savings_goal: Number(plan.savingsGoal || 0) }; }),
      recurring: data.recurring.map(function (item) { return { id: item.id, user_id: userId, name: item.name, amount: item.amount, category: item.category || null, due_day: item.dueDay || null, is_active: item.active !== false }; })
    };
  }
  async function upsertRows(table, rows, conflict) {
    if (!rows.length) return;
    const query = supabaseClient.from(table).upsert(rows, conflict ? { onConflict: conflict } : undefined);
    const result = await query;
    checkedResult(result, table);
  }
  async function deleteMissing(table, previousIds, currentRows) {
    const present = new Set(currentRows.map(function (row) { return row.id; }));
    const missing = Array.from(previousIds).filter(function (id) { return !present.has(id); });
    if (!missing.length) return;
    const result = await supabaseClient.from(table).delete().eq("user_id", currentUser.id).in("id", missing);
    checkedResult(result, table);
  }
  async function persistSnapshot() {
    if (!currentUser) return;
    const rows = cloudRows();
    await upsertRows("cards", rows.cards);
    await upsertRows("reserve_boxes", rows.reserves);
    await upsertRows("transactions", rows.transactions);
    await upsertRows("reserve_movements", rows.reserveMoves);
    await upsertRows("financial_goals", rows.goals);
    await upsertRows("monthly_plans", rows.plans, "user_id,reference_month");
    await upsertRows("recurring_bills", rows.recurring);
    await deleteMissing("transactions", cloudIds.transactions, rows.transactions);
    await deleteMissing("reserve_movements", cloudIds.reserveMoves, rows.reserveMoves);
    await deleteMissing("cards", cloudIds.cards, rows.cards);
    await deleteMissing("reserve_boxes", cloudIds.reserves, rows.reserves);
    await deleteMissing("financial_goals", cloudIds.goals, rows.goals);
    await deleteMissing("recurring_bills", cloudIds.recurring, rows.recurring);
    setCloudIds(rows);
  }
  function saveData() {
    if (!currentUser) return;
    clearTimeout(saveTimer);
    setSyncStatus("Salvando…", "saving");
    saveTimer = setTimeout(function () {
      saveQueue = saveQueue.catch(function () {}).then(persistSnapshot).then(function () {
        setSyncStatus("Salvo no Supabase", "saved");
      }).catch(function (error) {
        console.error("Falha ao salvar os dados no Supabase.", error);
        setSyncStatus("Falha ao salvar", "error");
        toast("Erro ao salvar no Supabase: " + error.message);
      });
    }, 350);
  }
  async function flushSave() {
    clearTimeout(saveTimer);
    saveQueue = saveQueue.catch(function () {}).then(persistSnapshot);
    await saveQueue;
  }
  function hasLegacyData(legacy) {
    return legacy.transactions.length + legacy.reserves.length + legacy.reserveMoves.length + legacy.goals.length + legacy.cards.length + legacy.recurring.length + Object.keys(legacy.plans).length > 0;
  }
  function remapLegacyData(legacy) {
    const cardIds = new Map(legacy.cards.map(function (card) { return [card.id, uid()]; }));
    const reserveIds = new Map(legacy.reserves.map(function (reserve) { return [reserve.id, uid()]; }));
    return {
      cards: legacy.cards.map(function (card) { return { ...card, id: cardIds.get(card.id) }; }),
      reserves: legacy.reserves.map(function (reserve) { return { ...reserve, id: reserveIds.get(reserve.id) }; }),
      transactions: legacy.transactions.map(function (tx) { return { ...tx, id: uid(), cardId: cardIds.get(tx.cardId) || "" }; }),
      reserveMoves: legacy.reserveMoves.map(function (move) { return { ...move, id: uid(), reserveId: reserveIds.get(move.reserveId) || "" }; }).filter(function (move) { return move.reserveId; }),
      goals: legacy.goals.map(function (goal) { return { ...goal, id: uid() }; }),
      recurring: legacy.recurring.map(function (item) { return { ...item, id: uid() }; }),
      plans: legacy.plans
    };
  }
  async function migrateLegacyDataIfNeeded() {
    const pendingMigration = localStorage.getItem(MIGRATION_KEY);
    if (pendingMigration) {
      try { data = JSON.parse(pendingMigration); }
      catch (error) { console.error("Não foi possível ler a migração pendente.", error); throw new Error("A migração local está corrompida. Seus dados antigos foram preservados no navegador."); }
      await persistSnapshot();
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(MIGRATION_KEY);
      return;
    }
    const remoteEmpty = Object.keys(cloudIds).every(function (key) { return cloudIds[key].size === 0; });
    if (!remoteEmpty) return;
    const legacy = loadData();
    if (!hasLegacyData(legacy)) return;
    const confirmed = window.confirm("Encontramos lançamentos antigos salvos neste navegador. Deseja migrá-los para o Supabase desta conta?");
    if (!confirmed) return;
    data = remapLegacyData(legacy);
    localStorage.setItem(MIGRATION_KEY, JSON.stringify(data));
    await persistSnapshot();
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(MIGRATION_KEY);
  }
  async function activateUser(user) {
    if (loadingUserId === user.id) return;
    loadingUserId = user.id;
    currentUser = user;
    showAuthView();
    document.getElementById("authFeedback").textContent = "Carregando seus dados…";
    try {
      await loadCloudData();
      await migrateLegacyDataIfNeeded();
      document.getElementById("profileEmail").textContent = user.email || "Minha conta";
      document.getElementById("profileAvatar").textContent = (user.email || "M").charAt(0).toUpperCase();
      showAppView();
      setSyncStatus("Conectado ao Supabase", "saved");
      render();
    } catch (error) {
      console.error("Não foi possível carregar os dados do Supabase.", error);
      currentUser = null;
      loadingUserId = "";
      showAuthView();
      document.getElementById("authFeedback").textContent = "Não foi possível carregar os dados: " + error.message;
      try {
        const result = await supabaseClient.auth.signOut();
        if (result.error) throw result.error;
      } catch (signOutError) {
        console.error("Não foi possível encerrar a sessão após a falha ao carregar os dados.", signOutError);
        document.getElementById("authFeedback").textContent += " Não foi possível encerrar a sessão; tente sair novamente.";
      }
    }
  }
  function configureAuth() {
    showAuthView();
    const config = window.MEU_FINANCEIRO_SUPABASE_CONFIG || {};
    const setup = document.getElementById("authSetupMessage");
    const form = document.getElementById("authForm");
    const setupReady = config.url && config.anonKey && !config.url.includes("SEU-PROJETO") && !config.anonKey.includes("COLE_SUA_CHAVE");
    if (!setupReady) {
      setup.hidden = false;
      setup.innerHTML = 'Para conectar, preencha <code>supabase-config.js</code> com a URL do projeto e a chave pública <code>anon</code>/<code>publishable</code> (Settings → API). Nunca use a chave <code>service_role</code>.';
      form.querySelectorAll("input,button").forEach(function (item) { item.disabled = true; });
      return;
    }
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      setup.hidden = false;
      setup.textContent = "Não foi possível carregar o cliente Supabase. Verifique sua conexão com a internet e atualize a página.";
      form.querySelectorAll("input,button").forEach(function (item) { item.disabled = true; });
      return;
    }
    supabaseClient = window.supabase.createClient(config.url, config.anonKey, { global: { fetch: fetchWithTimeout } });
    let signUpMode = false;
    document.getElementById("authModeToggle").addEventListener("click", function () {
      signUpMode = !signUpMode;
      document.getElementById("authTitle").textContent = signUpMode ? "Crie sua conta" : "Entre na sua conta";
      document.getElementById("authDescription").textContent = signUpMode ? "Use seu e-mail e uma senha com pelo menos 6 caracteres." : "Acesse suas finanças pessoais com segurança.";
      document.getElementById("authSubmit").textContent = signUpMode ? "Criar conta" : "Entrar";
      document.getElementById("authModeToggle").textContent = signUpMode ? "Já tem uma conta? Entrar" : "Ainda não tem conta? Criar conta";
      document.getElementById("authFeedback").textContent = "";
    });
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      const email = document.getElementById("authEmail").value.trim();
      const password = document.getElementById("authPassword").value;
      const submit = document.getElementById("authSubmit");
      submit.disabled = true;
      document.getElementById("authFeedback").textContent = signUpMode ? "Criando conta…" : "Entrando…";
      try {
        const result = signUpMode
          ? await supabaseClient.auth.signUp({ email: email, password: password })
          : await supabaseClient.auth.signInWithPassword({ email: email, password: password });
        if (result.error) throw result.error;
        if (result.data.session) await activateUser(result.data.user);
        else document.getElementById("authFeedback").textContent = "Conta criada. Confira seu e-mail para confirmar o cadastro e depois entre.";
      } catch (error) {
        document.getElementById("authFeedback").textContent = "Não foi possível autenticar: " + error.message;
      } finally {
        submit.disabled = false;
      }
    });
    document.getElementById("signOutButton").addEventListener("click", async function () {
      try { await flushSave(); }
      catch (error) { console.error("Falha ao sincronizar antes de sair.", error); toast("Não foi possível sincronizar antes de sair: " + error.message); return; }
      const result = await supabaseClient.auth.signOut();
      if (result.error) { toast("Não foi possível sair: " + result.error.message); return; }
      currentUser = null; loadingUserId = ""; data = emptyData(); showAuthView();
      document.getElementById("authFeedback").textContent = "Você saiu da sua conta.";
    });
    supabaseClient.auth.onAuthStateChange(function (event, session) {
      if (session && session.user && event !== "INITIAL_SESSION") setTimeout(function () { activateUser(session.user); }, 0);
      if (!session && event === "SIGNED_OUT") {
        currentUser = null; loadingUserId = ""; data = emptyData();
        showAuthView();
      }
    });
    supabaseClient.auth.getSession().then(function (result) {
      if (result.error) throw result.error;
      if (result.data.session) return activateUser(result.data.session.user);
      showAuthView();
    }).catch(function (error) {
      console.error("Não foi possível iniciar a sessão Supabase.", error);
      document.getElementById("authFeedback").textContent = "Erro ao conectar ao Supabase: " + error.message;
    });
  }
  function saveData() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); }
    catch (error) { console.error("Não foi possível salvar os dados financeiros.", error); toast("Não foi possível salvar. Verifique o espaço disponível no navegador."); }
  }
  function txMonth(tx) { return tx.month || (tx.date ? tx.date.slice(0, 7) : ""); }
  function isIncome(tx) { return tx.type === "income"; }
  function isExpense(tx) { return tx.type === "expense"; }
  function isReceived(tx) { return tx.status === "received"; }
  function isPaid(tx) { return tx.status === "paid"; }
  function txByMonth(key) { return data.transactions.filter(function (tx) { return txMonth(tx) === key; }); }
  function sums(key) {
    const txs = txByMonth(key);
    const income = txs.filter(function (tx) { return isIncome(tx) && isReceived(tx); }).reduce(function (sum, tx) { return sum + Number(tx.amount); }, 0);
    const expenses = txs.filter(function (tx) { return isExpense(tx) && isPaid(tx); }).reduce(function (sum, tx) { return sum + Number(tx.amount); }, 0);
    const plannedIncome = txs.filter(function (tx) { return isIncome(tx) && tx.status === "pending"; }).reduce(function (sum, tx) { return sum + Number(tx.amount); }, 0);
    const plannedExpenses = txs.filter(function (tx) { return isExpense(tx) && tx.status === "pending"; }).reduce(function (sum, tx) { return sum + Number(tx.amount); }, 0);
    return { income: income, expenses: expenses, plannedIncome: plannedIncome, plannedExpenses: plannedExpenses, saved: income - expenses };
  }
  function reserveTotal() { return data.reserves.reduce(function (sum, reserve) { return sum + Number(reserve.balance || 0); }, 0); }
  function availableBalance() {
    const received = data.transactions.filter(function (tx) { return isIncome(tx) && isReceived(tx); }).reduce(function (sum, tx) { return sum + Number(tx.amount); }, 0);
    const paid = data.transactions.filter(function (tx) { return isExpense(tx) && isPaid(tx); }).reduce(function (sum, tx) { return sum + Number(tx.amount); }, 0);
    const deposits = data.reserveMoves.filter(function (move) { return move.type === "deposit"; }).reduce(function (sum, move) { return sum + Number(move.amount); }, 0);
    const withdrawals = data.reserveMoves.filter(function (move) { return move.type === "withdrawal"; }).reduce(function (sum, move) { return sum + Number(move.amount); }, 0);
    return received - paid - deposits + withdrawals;
  }
  function totalInvested() { return data.reserves.filter(function (reserve) { return reserve.kind === "investment"; }).reduce(function (sum, reserve) { return sum + Number(reserve.balance || 0); }, 0); }
  function changeCardUsage(tx, multiplier) {
    if (!tx || !isExpense(tx) || tx.status !== "paid" || !tx.cardId) return;
    const card = data.cards.find(function (item) { return item.id === tx.cardId; });
    if (card) card.used = Math.max(0, Number(card.used || 0) + Number(tx.amount) * multiplier);
  }
  function previousMonth(key) { const date = monthDate(key); date.setMonth(date.getMonth() - 1); return monthKey(date); }
  function monthOptions(value) {
    const keys = new Set();
    for (let offset = -11; offset <= 3; offset++) { const date = new Date(currentDate.getFullYear(), currentDate.getMonth() + offset, 1); keys.add(monthKey(date)); }
    data.transactions.forEach(function (tx) { const key = txMonth(tx); if (/^\d{4}-\d{2}$/.test(key)) keys.add(key); });
    Object.keys(data.plans).forEach(function (key) { if (/^\d{4}-\d{2}$/.test(key)) keys.add(key); });
    if (value) keys.add(value);
    return Array.from(keys).sort().map(function (key) { return '<option value="' + key + '"' + (key === value ? " selected" : "") + ">" + escapeHtml(monthLabel(key, true)) + "</option>"; }).join("");
  }
  function monthSelect(value, className) { return '<select class="select-control ' + (className || "") + '" data-month-select aria-label="Filtrar por mês">' + monthOptions(value) + "</select>"; }
  function heading(title, subtitle, actions) { return '<div class="page-heading"><div><p class="eyebrow">' + escapeHtml(monthLabel(selectedMonth, true)) + '</p><h1>' + title + '</h1><p class="page-subtitle">' + subtitle + '</p></div><div class="heading-actions">' + (actions || "") + "</div></div>"; }
  function statCard(label, value, icon, tone, foot, extraClass) { return '<article class="stat-card ' + (extraClass || "") + '"><div class="stat-head"><span>' + label + '</span><span class="stat-icon ' + tone + '">' + icon + '</span></div><div class="stat-value">' + value + '</div><div class="stat-foot">' + foot + "</div></article>"; }
  function emptyChart(title, detail) { return '<div class="chart-empty"><span>⌁</span><strong>' + title + "</strong><span>" + detail + "</span></div>"; }
  function chartBars() {
    const keys = []; for (let i = 5; i >= 0; i--) { const date = new Date(monthDate(selectedMonth)); date.setMonth(date.getMonth() - i); keys.push(monthKey(date)); }
    const values = keys.map(sums); const max = Math.max.apply(null, values.reduce(function (all, x) { all.push(x.income, x.expenses); return all; }, [0]));
    if (max === 0) return emptyChart("Seu histórico aparecerá aqui", "Adicione receitas e despesas para acompanhar os últimos 6 meses.");
    return '<div class="bar-chart">' + values.map(function (value, index) {
      const incomeHeight = value.income ? Math.max(3, value.income / max * 100) : 2;
      const expenseHeight = value.expenses ? Math.max(3, value.expenses / max * 100) : 2;
      return '<div class="bar-month"><div class="bar-pair"><span class="bar income" title="Receitas: ' + money(value.income) + '" style="height:' + incomeHeight + '%"></span><span class="bar expense" title="Despesas: ' + money(value.expenses) + '" style="height:' + expenseHeight + '%"></span></div><span class="bar-label">' + escapeHtml(monthLabel(keys[index], false).replace(".", "")) + "</span></div>";
    }).join("") + "</div>";
  }
  function categoryChart(key) {
    const categories = {};
    txByMonth(key).filter(function (tx) { return isExpense(tx) && isPaid(tx); }).forEach(function (tx) { categories[tx.category || "Outros"] = (categories[tx.category || "Outros"] || 0) + Number(tx.amount); });
    const rows = Object.keys(categories).map(function (name) { return { name: name, value: categories[name] }; }).sort(function (a, b) { return b.value - a.value; }).slice(0, 6);
    const total = rows.reduce(function (sum, row) { return sum + row.value; }, 0);
    if (!total) return emptyChart("Sem despesas neste mês", "Os gastos por categoria aparecerão após seus lançamentos.");
    let offset = 0;
    const circumference = 2 * Math.PI * 38;
    const circles = rows.map(function (row, index) { const length = row.value / total * circumference; const circle = '<circle cx="50" cy="50" r="38" fill="none" stroke="' + categoryColors[index % categoryColors.length] + '" stroke-width="10" stroke-dasharray="' + length + " " + (circumference - length) + '" stroke-dashoffset="-' + offset + '"/>'; offset += length; return circle; }).join("");
    return '<div class="category-layout"><div class="donut-wrap"><svg viewBox="0 0 100 100" role="img" aria-label="Distribuição das despesas por categoria"><circle cx="50" cy="50" r="38" fill="none" stroke="#f1f3f2" stroke-width="10"/>' + circles + '</svg><div class="donut-total">' + money(total).replace("R$", "").trim() + '<small>despesas</small></div></div><div class="category-legend">' + rows.map(function (row, index) { return '<div class="category-row"><i class="legend-dot" style="background:' + categoryColors[index % categoryColors.length] + '"></i><span>' + escapeHtml(row.name) + '</span><strong>' + money(row.value) + "</strong></div>"; }).join("") + "</div></div>";
  }
  function historySparkline() {
    const keys = []; for (let i = 5; i >= 0; i--) { const date = new Date(monthDate(selectedMonth)); date.setMonth(date.getMonth() - i); keys.push(monthKey(date)); }
    const vals = keys.map(function (key) { return sums(key).saved; }); const min = Math.min.apply(null, vals.concat([0])); const max = Math.max.apply(null, vals.concat([0])); const spread = max - min || 1;
    const points = vals.map(function (value, index) { return (index * 100 / Math.max(1, vals.length - 1)) + "," + (44 - ((value - min) / spread * 34)); }).join(" ");
    return '<svg class="sparkline" viewBox="0 0 100 50" preserveAspectRatio="none" aria-label="Evolução da economia mensal"><polyline points="' + points + '" fill="none" stroke="#71b993" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/>' + vals.map(function (value, index) { const y = 44 - ((value - min) / spread * 34); return '<circle cx="' + (index * 100 / Math.max(1, vals.length - 1)) + '" cy="' + y + '" r="2.4" fill="#fff" stroke="#71b993" stroke-width="1.5" vector-effect="non-scaling-stroke"/>'; }).join("") + "</svg>";
  }
  function sparkline(values, label, color) {
    const min = Math.min.apply(null, values.concat([0])); const max = Math.max.apply(null, values.concat([0])); const spread = max - min || 1;
    const points = values.map(function (value, index) { return (index * 100 / Math.max(1, values.length - 1)) + "," + (44 - ((value - min) / spread * 34)); }).join(" ");
    return '<svg class="sparkline" viewBox="0 0 100 50" preserveAspectRatio="none" aria-label="' + label + '"><polyline points="' + points + '" fill="none" stroke="' + color + '" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/>' + values.map(function (value, index) { const y = 44 - ((value - min) / spread * 34); return '<circle cx="' + (index * 100 / Math.max(1, values.length - 1)) + '" cy="' + y + '" r="2.4" fill="#fff" stroke="' + color + '" stroke-width="1.5" vector-effect="non-scaling-stroke"/>'; }).join("") + "</svg>";
  }
  function netWorthSparkline() {
    const keys = []; for (let i = 5; i >= 0; i--) { const date = new Date(monthDate(selectedMonth)); date.setMonth(date.getMonth() - i); keys.push(monthKey(date)); }
    const values = keys.map(function (key) { const endDate = key + "-31"; return data.transactions.filter(function (tx) { return tx.date <= endDate && ((isIncome(tx) && isReceived(tx)) || (isExpense(tx) && isPaid(tx))); }).reduce(function (total, tx) { return total + (isIncome(tx) ? Number(tx.amount) : -Number(tx.amount)); }, 0); });
    return sparkline(values, "Evolução do patrimônio financeiro", "#7298d0");
  }
  function reserveSparkline() {
    const keys = []; for (let i = 5; i >= 0; i--) { const date = new Date(monthDate(selectedMonth)); date.setMonth(date.getMonth() - i); keys.push(monthKey(date)); }
    const values = keys.map(function (key) { const endDate = key + "-31"; return data.reserveMoves.filter(function (move) { return move.date <= endDate; }).reduce(function (total, move) { return total + (move.type === "deposit" ? Number(move.amount) : -Number(move.amount)); }, 0); });
    return sparkline(values, "Evolução das reservas", "#7298d0");
  }
  function txStatus(tx) { if (tx.type === "income") return tx.status === "received" ? '<span class="badge received">Recebido</span>' : '<span class="badge pending">Pendente</span>'; return tx.status === "paid" ? '<span class="badge paid">Pago</span>' : '<span class="badge planned">Previsto</span>'; }
  function transactionRows(txs, limit) {
    const rows = txs.slice().sort(function (a, b) { return (b.date || "").localeCompare(a.date || ""); }).slice(0, limit || txs.length);
    if (!rows.length) return '<tr><td class="empty-row" colspan="6">Nenhum lançamento por aqui. Adicione sua primeira receita ou despesa.</td></tr>';
    return rows.map(function (tx) {
      return '<tr><td><div class="td-main">' + escapeHtml(tx.description) + '</div><div class="td-secondary">' + escapeHtml(tx.category || tx.source || "Lançamento") + '</div></td><td>' + dateLabel(tx.date) + '</td><td>' + escapeHtml(tx.category || tx.source || "—") + '</td><td>' + txStatus(tx) + '</td><td class="money ' + (isIncome(tx) ? "income" : "expense") + '">' + (isIncome(tx) ? "+" : "−") + money(tx.amount) + '</td><td><button class="button-quiet" aria-label="Editar lançamento" data-edit-tx="' + escapeHtml(tx.id) + '">✎</button><button class="button-quiet" aria-label="Excluir lançamento" data-delete-tx="' + escapeHtml(tx.id) + '">×</button></td></tr>';
    }).join("");
  }
  function dashboardPage() {
    const month = sums(selectedMonth); const prior = sums(previousMonth(selectedMonth));
    const commitment = month.income ? month.expenses / month.income * 100 : 0;
    const savingsRate = month.income ? month.saved / month.income * 100 : 0;
    const change = prior.expenses ? (month.expenses - prior.expenses) / prior.expenses * 100 : null;
    const spendingFoot = change === null
      ? (month.expenses > 0 ? '<span class="trend-bad">Novos gastos</span> neste mês' : "Sem gastos pagos neste mês")
      : '<span class="' + (change <= 0 ? "trend-good" : "trend-bad") + '">' + (change > 0 ? "↑ " : "↓ ") + Math.abs(change).toFixed(0) + "%</span> vs. mês anterior";
    const recent = data.transactions.filter(function (tx) { return txMonth(tx) === selectedMonth; });
    const reserveTarget = data.reserves.reduce(function (sum, reserve) { return sum + Number(reserve.target || 0); }, 0);
    const reservePercent = reserveTarget ? Math.min(100, reserveTotal() / reserveTarget * 100) : 0;
    const netWorth = availableBalance() + reserveTotal();
    return heading("Seu dinheiro, em perspectiva", "Um panorama simples para você tomar decisões com confiança.", monthSelect(selectedMonth)) +
      (data.transactions.length || data.reserves.length || data.goals.length || data.cards.length
        ? ""
        : '<section class="welcome-card"><div><span class="welcome-kicker">SEU PONTO DE PARTIDA</span><h2>Vamos organizar seu dinheiro?</h2><p>Registre suas primeiras movimentações para ver seu saldo, acompanhar gastos e montar suas reservas.</p><div class="welcome-steps"><span><b>01</b> Registre uma receita</span><span><b>02</b> Acompanhe suas despesas</span><span><b>03</b> Crie uma reserva</span></div></div><div class="welcome-actions"><button class="button button-primary" data-action="add-income">＋ Registrar receita</button><button class="button button-secondary" data-action="add-expense">Registrar despesa</button></div></section>') +
      '<div class="stats-grid dashboard-primary">' +
      statCard("Saldo disponível", money(availableBalance()), "◉", "green", "Em conta, descontadas as reservas", "stat-primary") +
      statCard("Receitas do mês", money(month.income), "↗", "green", "Entradas recebidas em " + escapeHtml(monthLabel(selectedMonth, false))) +
      statCard("Despesas do mês", money(month.expenses), "↘", "red", spendingFoot) +
      statCard("Economia do mês", money(month.saved), "＋", "blue", savingsRate.toFixed(0) + "% da renda economizada") +
      '</div><div class="stats-grid dashboard-secondary">' +
      statCard("Guardado em reservas", money(reserveTotal()), "◉", "blue", data.reserves.length + " caixinha(s) ativa(s)", "stat-compact") +
      statCard("Total investido", money(totalInvested()), "↗", "gold", "Patrimônio total: " + money(netWorth), "stat-compact") +
      statCard("Renda comprometida", commitment.toFixed(0) + "%", "⌁", "red", "Despesas pagas ÷ receitas recebidas", "stat-compact") +
      statCard("Renda economizada", savingsRate.toFixed(0) + "%", "◎", "green", month.income ? "Meta de 20%: " + (savingsRate >= 20 ? "alcançada" : "em andamento") : "Registre receitas para acompanhar", "stat-compact") +
      '</div><div class="dashboard-grid"><section class="panel"><div class="panel-heading"><div><h2 class="panel-title">Receitas x despesas</h2><p class="panel-hint">Comparativo dos últimos 6 meses</p></div><div class="chart-legend"><span><i class="legend-dot" style="background:#78c2a0"></i>Receitas</span><span><i class="legend-dot" style="background:#f1a39d"></i>Despesas</span></div></div><div class="chart-wrap">' + chartBars() + '</div></section><section class="panel"><div class="panel-heading"><div><h2 class="panel-title">Gastos por categoria</h2><p class="panel-hint">Despesas pagas no período</p></div><button class="panel-action" data-page="transactions">Ver lançamentos →</button></div>' + categoryChart(selectedMonth) + '</section></div>' +
      '<div class="mini-grid"><section class="panel"><div class="panel-heading"><div><h2 class="panel-title">Evolução das reservas</h2><p class="panel-hint">Total acumulado em suas caixinhas</p></div><button class="panel-action" data-page="reserves">Ver reservas →</button></div><div class="mini-metric"><strong>' + money(reserveTotal()) + '</strong><span>' + (reserveTarget ? reservePercent.toFixed(0) + "% da meta total" : "Crie sua primeira caixinha") + '</span></div><div class="progress-track"><div class="progress-fill blue" style="width:' + reservePercent + '%"></div></div><div class="progress-meta"><span>Progresso total</span><span>' + money(reserveTarget) + ' de meta</span></div>' + reserveSparkline() + '</section><section class="panel"><div class="panel-heading"><div><h2 class="panel-title">Evolução da economia</h2><p class="panel-hint">Quanto sobrou em cada mês</p></div><button class="panel-action" data-page="reports">Analisar →</button></div><div class="mini-metric"><strong>' + money(month.saved) + '</strong><span>' + escapeHtml(monthLabel(selectedMonth, false)) + '</span></div>' + historySparkline() + '</section><section class="panel"><div class="panel-heading"><div><h2 class="panel-title">Evolução do patrimônio</h2><p class="panel-hint">Saldo acumulado mês a mês</p></div><button class="panel-action" data-page="reports">Relatórios →</button></div><div class="mini-metric"><strong>' + money(netWorth) + '</strong><span>patrimônio atual</span></div>' + netWorthSparkline() + '</section></div>' +
      '<section class="panel table-panel"><div class="panel-heading"><div><h2 class="panel-title">Últimos lançamentos</h2><p class="panel-hint">Movimentações de ' + escapeHtml(monthLabel(selectedMonth, true)) + '</p></div><button class="panel-action" data-page="transactions">Ver todos →</button></div><div class="table-wrap"><table><thead><tr><th>DESCRIÇÃO</th><th>DATA</th><th>CATEGORIA</th><th>STATUS</th><th>VALOR</th><th></th></tr></thead><tbody>' + transactionRows(recent, 5) + "</tbody></table></div></section>";
  }
  function transactionPage() {
    const visible = txByMonth(selectedMonth).filter(function (tx) { return (tx.description + " " + (tx.category || "")).toLowerCase().includes(searchQuery.toLowerCase()); });
    const month = sums(selectedMonth);
    return heading("Lançamentos", "Acompanhe receitas, despesas e o que ainda está previsto.", '<button class="button button-secondary" data-action="add-income">＋ Receita</button><button class="button button-primary" data-action="add-expense">＋ Despesa</button>') +
      '<div class="stats-grid">' + statCard("Receitas recebidas", money(month.income), "↗", "green", "Neste mês") + statCard("Despesas pagas", money(month.expenses), "↘", "red", "Neste mês") + statCard("Receitas pendentes", money(month.plannedIncome), "◷", "gold", "Aguardando recebimento") + statCard("Despesas previstas", money(month.plannedExpenses), "◷", "blue", "Ainda não pagas") + '</div><section class="panel table-panel"><div class="table-toolbar"><div><h2 class="panel-title">Todas as movimentações</h2><p class="panel-hint">' + visible.length + ' lançamento(s) em ' + escapeHtml(monthLabel(selectedMonth, true)) + '</p></div><div class="filter-row">' + monthSelect(selectedMonth) + '<input class="search-input" id="txSearch" type="search" placeholder="Buscar lançamento…" value="' + escapeHtml(searchQuery) + '"></div></div><div class="table-wrap"><table><thead><tr><th>DESCRIÇÃO</th><th>DATA</th><th>CATEGORIA</th><th>STATUS</th><th>VALOR</th><th></th></tr></thead><tbody>' + transactionRows(visible) + '</tbody></table></div></section><section class="panel" style="margin-top:13px"><div class="notice"><strong>Importante:</strong> transferências para reservas não são lançamentos de despesa. Compras no cartão são registradas uma única vez; o pagamento da fatura não deve ser lançado novamente como gasto.</div></section>';
  }
  function reservePage() {
    const target = data.reserves.reduce(function (sum, reserve) { return sum + Number(reserve.target || 0); }, 0);
    const cards = data.reserves.map(function (reserve) {
      const percent = reserve.target ? Math.min(100, reserve.balance / reserve.target * 100) : 0;
      const remaining = Math.max(0, reserve.target - reserve.balance);
      const due = reserve.deadline ? "Prazo: " + dateLabel(reserve.deadline) : (reserve.monthly ? money(reserve.monthly) + "/mês" : "Sem prazo definido");
      return '<article class="reserve-card"><div class="reserve-top"><span class="reserve-emoji">' + escapeHtml(reserve.emoji || "◉") + '</span><div><div class="reserve-name">' + escapeHtml(reserve.name) + '</div><div class="reserve-description">' + (reserve.kind === "investment" ? "Investimento" : "Reserva financeira") + '</div></div></div><div class="reserve-amount">' + money(reserve.balance) + '</div><div class="reserve-target">de ' + money(reserve.target) + ' · faltam ' + money(remaining) + '</div><div class="progress-track"><div class="progress-fill" style="width:' + percent + '%"></div></div><div class="reserve-footer"><span>' + percent.toFixed(0) + '% concluído</span><span>' + escapeHtml(due) + '</span></div><div class="reserve-actions"><button class="button button-secondary" data-action="move-reserve" data-id="' + escapeHtml(reserve.id) + '" data-move="deposit">＋ Depositar</button><button class="button button-secondary" data-action="move-reserve" data-id="' + escapeHtml(reserve.id) + '" data-move="withdrawal">− Retirar</button><button class="button button-quiet" aria-label="Excluir reserva" data-delete-reserve="' + escapeHtml(reserve.id) + '">×</button></div></article>';
    }).join("");
    const history = data.reserveMoves.slice().sort(function (a, b) { return (b.date || "").localeCompare(a.date || ""); }).slice(0, 8);
    const historyRows = history.length ? history.map(function (move) { const reserve = data.reserves.find(function (item) { return item.id === move.reserveId; }); return '<div class="list-item"><div><strong>' + escapeHtml(reserve ? reserve.name : "Reserva removida") + '</strong><small>' + dateLabel(move.date) + " · " + (move.type === "deposit" ? "Depósito" : "Retirada") + '</small></div><span class="item-value ' + (move.type === "deposit" ? "trend-good" : "trend-bad") + '">' + (move.type === "deposit" ? "+" : "−") + money(move.amount) + "</span></div>"; }).join("") : '<div class="empty-state"><strong>Seu histórico começa aqui</strong>Registre depósitos e retiradas para acompanhar.</div>';
    return heading("Minhas reservas", "Separe seu dinheiro por objetivo e acompanhe cada conquista.", '<button class="button button-primary" data-action="add-reserve">＋ Nova caixinha</button>') + '<div class="stats-grid">' + statCard("Total guardado", money(reserveTotal()), "◉", "blue", data.reserves.length + " objetivo(s)") + statCard("Meta total", money(target), "◎", "green", "Soma das metas das caixinhas") + statCard("Falta para as metas", money(Math.max(0, target - reserveTotal())), "⌁", "gold", "Considerando o saldo atual") + statCard("Investido", money(totalInvested()), "↗", "blue", "Incluído nas reservas") + '</div><div class="reserve-grid">' + (cards || '<section class="panel empty-state reserve-empty"><span class="piggy-bank-art" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4.5 14.5a7.5 7.5 0 0 1 12.8-5.3l2.4-.4.7 2.5a4.5 4.5 0 0 1 1.1 3c0 2.3-1.6 4.1-4 4.8V22h-2v-2H9v2H7v-3.1a7.2 7.2 0 0 1-2.5-4.4Z"/><path d="M8 8.6 7 5.5c1.8-.2 3.3.7 4 2.5M12.5 7.5h3M4.5 12.5c-2-1.2-2.4 1.5-.4 2.2M20.2 13.7h.01"/></svg></span><strong>Comece criando sua primeira caixinha</strong><span class="reserve-empty-copy">Organize a reserva de emergência, uma viagem ou qualquer objetivo.</span></section>') + '</div><section class="panel table-panel" style="margin-top:14px"><div class="panel-heading"><div><h2 class="panel-title">Histórico de movimentações</h2><p class="panel-hint">Depósitos e retiradas são transferências internas, não receitas ou despesas.</p></div></div><div class="list-stack">' + historyRows + '</div></section>';
  }
  function goalPage() {
    const cards = data.goals.map(function (goal) { const percent = goal.target ? Math.min(100, goal.current / goal.target * 100) : 0; const remaining = Math.max(0, goal.target - goal.current); const months = goal.monthly > 0 ? Math.ceil(remaining / goal.monthly) : null; return '<article class="reserve-card goal-card"><div class="goal-header"><span class="reserve-emoji">' + escapeHtml(goal.emoji || "◎") + '</span><span class="goal-tag">' + escapeHtml(goal.category || "Pessoal") + '</span></div><div class="reserve-name" style="margin-top:15px">' + escapeHtml(goal.name) + '</div><div class="reserve-amount">' + money(goal.current) + '</div><div class="reserve-target">de ' + money(goal.target) + ' · faltam ' + money(remaining) + '</div><div class="progress-track"><div class="progress-fill blue" style="width:' + percent + '%"></div></div><div class="reserve-footer"><span>' + percent.toFixed(0) + '% concluído</span><span>' + (goal.deadline ? escapeHtml(dateLabel(goal.deadline)) : (months ? "Em " + months + " mês(es)" : "Defina um prazo")) + '</span></div><div class="reserve-footer"><span>Contribuição mensal</span><strong>' + money(goal.monthly) + '</strong></div><div class="reserve-actions"><button class="button button-secondary" data-action="edit-goal" data-id="' + escapeHtml(goal.id) + '">Editar meta</button><button class="button button-quiet" aria-label="Excluir meta" data-delete-goal="' + escapeHtml(goal.id) + '">×</button></div></article>'; }).join("");
    const totalTarget = data.goals.reduce(function (sum, goal) { return sum + Number(goal.target || 0); }, 0);
    const totalCurrent = data.goals.reduce(function (sum, goal) { return sum + Number(goal.current || 0); }, 0);
    return heading("Metas financeiras", "Transforme seus planos em objetivos claros e acompanhe seu progresso.", '<button class="button button-primary" data-action="add-goal">＋ Nova meta</button>') + '<div class="stats-grid">' + statCard("Metas ativas", String(data.goals.length), "◎", "blue", "Objetivos em andamento") + statCard("Valor dos objetivos", money(totalTarget), "⌁", "gold", "Somatório das metas") + statCard("Já conquistado", money(totalCurrent), "↗", "green", "Progresso acumulado") + statCard("Falta alcançar", money(Math.max(0, totalTarget - totalCurrent)), "◷", "red", "Para concluir todos os objetivos") + '</div><div class="reserve-grid">' + (cards || '<section class="panel empty-state"><strong>Nenhuma meta cadastrada</strong>Defina um objetivo e descubra quanto precisa guardar por mês.</section>') + '</div>';
  }
  function planPage() {
    const plan = data.plans[selectedMonth] || { salary: "", extra: "", expensePlan: "", reservePlan: "", savingsGoal: "" };
    const month = sums(selectedMonth);
    const incomePlan = Number(plan.salary || 0) + Number(plan.extra || 0);
    const anticipated = incomePlan - Number(plan.expensePlan || 0) - Number(plan.reservePlan || 0);
    return heading("Planejamento mensal", "Planeje o mês com antecedência; cada período mantém seu próprio histórico.", monthSelect(selectedMonth)) + '<section class="panel"><div class="panel-heading"><div><h2 class="panel-title">Seu plano para ' + escapeHtml(monthLabel(selectedMonth, true)) + '</h2><p class="panel-hint">Ajuste os valores conforme seus planos. As alterações são salvas automaticamente.</p></div><span class="badge neutral">Rascunho salvo neste dispositivo</span></div><div class="form-grid" id="planForm"><div class="form-field"><label for="planSalary">Salário previsto</label><input class="form-control plan-input" id="planSalary" data-plan="salary" type="number" min="0" step="0.01" value="' + escapeHtml(plan.salary) + '" placeholder="0,00"></div><div class="form-field"><label for="planExtra">Receitas extras previstas</label><input class="form-control plan-input" id="planExtra" data-plan="extra" type="number" min="0" step="0.01" value="' + escapeHtml(plan.extra) + '" placeholder="0,00"></div><div class="form-field"><label for="planExpenses">Despesas previstas</label><input class="form-control plan-input" id="planExpenses" data-plan="expensePlan" type="number" min="0" step="0.01" value="' + escapeHtml(plan.expensePlan) + '" placeholder="0,00"></div><div class="form-field"><label for="planReserve">Valor destinado às reservas</label><input class="form-control plan-input" id="planReserve" data-plan="reservePlan" type="number" min="0" step="0.01" value="' + escapeHtml(plan.reservePlan) + '" placeholder="0,00"></div><div class="form-field"><label for="planGoal">Meta de economia do mês</label><input class="form-control plan-input" id="planGoal" data-plan="savingsGoal" type="number" min="0" step="0.01" value="' + escapeHtml(plan.savingsGoal) + '" placeholder="0,00"></div></div><div class="planning-summary" style="margin-top:18px"><div class="planning-cell"><span>Total de entradas planejadas</span><strong>' + money(incomePlan) + '</strong></div><div class="planning-cell"><span>Despesas realizadas</span><strong>' + money(month.expenses) + '</strong></div><div class="planning-cell"><span>Despesas previstas</span><strong>' + money(month.plannedExpenses) + '</strong></div><div class="planning-cell"><span>Saldo após o plano</span><strong>' + money(anticipated) + '</strong></div></div><div class="notice"><strong>Seu mês continua salvo.</strong> Os planos são independentes por mês e não alteram os lançamentos ou saldos realizados.</div></section>';
  }
  function accountsPage() {
    const cards = data.cards.map(function (card, index) { const used = Number(card.used || 0); const limit = Number(card.limit || 0); const invoice = Number(card.invoiceAmount == null ? used : card.invoiceAmount); const percent = limit ? Math.min(100, used / limit * 100) : 0; const invoiceStatus = card.invoiceStatus === "closed" ? "Fechada" : "Aberta"; return '<div><article class="account-card ' + (index % 2 ? "blue-card" : "") + '"><div><small>CARTÃO DE CRÉDITO · FATURA ' + invoiceStatus.toUpperCase() + '</small><strong style="display:block;margin-top:8px">' + escapeHtml(card.name) + '</strong></div><div><small>FATURA ATUAL · ' + invoiceStatus.toUpperCase() + '</small><div class="limit">' + money(invoice) + '</div><div class="progress-track" style="background:#ffffff38;margin-top:10px"><div class="progress-fill" style="width:' + percent + '%;background:#fff"></div></div><small style="display:block;margin-top:7px">Limite disponível: ' + money(Math.max(0, limit - used)) + ' / ' + money(limit) + ' · Venc. ' + (card.dueDay ? "dia " + escapeHtml(card.dueDay) : "—") + (card.closingDay ? ' · Fecha dia ' + escapeHtml(card.closingDay) : "") + '</small></div></article><div class="account-actions"><button class="button button-secondary" data-action="edit-card" data-id="' + escapeHtml(card.id) + '">Editar cartão</button><button class="button button-quiet" aria-label="Excluir cartão" data-delete-card="' + escapeHtml(card.id) + '">×</button></div></div>'; }).join("");
    const recurring = data.recurring.map(function (item) { return '<div class="list-item"><div><strong>' + escapeHtml(item.name) + '</strong><small>' + escapeHtml(item.category || "Conta recorrente") + ' · vencimento dia ' + escapeHtml(item.dueDay || "—") + '</small></div><span class="item-value">' + money(item.amount) + '</span><button class="button-quiet" aria-label="Excluir conta recorrente" data-delete-recurring="' + escapeHtml(item.id) + '">×</button></div>'; }).join("");
    return heading("Cartões e contas", "Organize limites, faturas e compromissos recorrentes.", '<button class="button button-secondary" data-action="add-recurring">＋ Conta recorrente</button><button class="button button-primary" data-action="add-card">＋ Novo cartão</button>') + '<section class="panel" style="margin-bottom:14px"><div class="panel-heading"><div><h2 class="panel-title">Meus cartões</h2><p class="panel-hint">Lance cada compra no cartão uma única vez como despesa. Não lance o pagamento da fatura novamente.</p></div></div><div class="account-grid">' + (cards || '<div class="empty-state"><strong>Nenhum cartão cadastrado</strong>Adicione um cartão para acompanhar limite e utilização.</div>') + '</div></section><section class="panel"><div class="panel-heading"><div><h2 class="panel-title">Contas recorrentes</h2><p class="panel-hint">Mensalidades, assinaturas e outras obrigações fixas.</p></div><button class="panel-action" data-action="add-recurring">＋ Adicionar</button></div><div class="list-stack">' + (recurring || '<div class="empty-state"><strong>Nenhuma conta recorrente</strong>Cadastre compromissos que se repetem para manter tudo organizado.</div>') + '</div></section>';
  }
  function reportPage() {
    const keys = []; for (let i = 5; i >= 0; i--) { const date = new Date(monthDate(selectedMonth)); date.setMonth(date.getMonth() - i); keys.push(monthKey(date)); }
    const values = keys.map(function (key) { return { key: key, ...sums(key) }; });
    const categoryTotals = {};
    data.transactions.filter(function (tx) { return isExpense(tx) && isPaid(tx); }).forEach(function (tx) { const category = tx.category || "Outros"; categoryTotals[category] = (categoryTotals[category] || 0) + Number(tx.amount); });
    const topCategory = Object.keys(categoryTotals).sort(function (a, b) { return categoryTotals[b] - categoryTotals[a]; })[0];
    const best = values.slice().sort(function (a, b) { return b.saved - a.saved; })[0];
    const tableRows = values.slice().reverse().map(function (value) { return "<tr><td class=\"td-main\">" + escapeHtml(monthLabel(value.key, true)) + "</td><td class=\"money income\">" + money(value.income) + "</td><td class=\"money expense\">" + money(value.expenses) + "</td><td class=\"money\">" + money(value.saved) + "</td><td>" + (value.income ? (value.saved / value.income * 100).toFixed(0) + "%" : "—") + "</td></tr>"; }).join("");
    return heading("Relatórios e análises", "Entenda seus hábitos financeiros e acompanhe sua evolução.", monthSelect(selectedMonth)) + '<div class="report-grid"><section class="panel report-kpi"><span>Melhor mês no período</span><strong>' + (best && best.saved > 0 ? escapeHtml(monthLabel(best.key, true)) : "—") + '</strong><span>' + (best && best.saved > 0 ? money(best.saved) + " economizados" : "Registre movimentações para comparar") + '</span></section><section class="panel report-kpi"><span>Categoria que mais pesa</span><strong>' + (topCategory ? escapeHtml(topCategory) : "—") + '</strong><span>' + (topCategory ? money(categoryTotals[topCategory]) + " em despesas pagas" : "Sem despesas registradas ainda") + '</span></section></div><section class="panel" style="margin-top:13px"><div class="panel-heading"><div><h2 class="panel-title">Comparativo dos últimos 6 meses</h2><p class="panel-hint">Receitas recebidas, despesas pagas e economia mensal.</p></div><div class="chart-legend"><span><i class="legend-dot" style="background:#78c2a0"></i>Receitas</span><span><i class="legend-dot" style="background:#f1a39d"></i>Despesas</span></div></div><div class="chart-wrap">' + chartBars() + '</div></section><section class="panel table-panel" style="margin-top:13px"><div class="panel-heading"><div><h2 class="panel-title">Resumo mensal</h2><p class="panel-hint">Seu histórico permanece disponível ao longo dos meses.</p></div></div><div class="table-wrap"><table><thead><tr><th>MÊS</th><th>RECEITAS</th><th>DESPESAS</th><th>ECONOMIA</th><th>RENDA ECONOMIZADA</th></tr></thead><tbody>' + (tableRows || '<tr><td colspan="5" class="empty-row">Sem dados para exibir.</td></tr>') + '</tbody></table></div></section><section class="mini-grid" style="margin-top:13px"><div class="panel"><div class="panel-heading"><div><h2 class="panel-title">Patrimônio financeiro</h2><p class="panel-hint">Saldo disponível mais reservas</p></div></div><div class="mini-metric"><strong>' + money(availableBalance() + reserveTotal()) + '</strong><span>total atual</span></div><div class="list-item"><span>Disponível em conta</span><strong class="item-value">' + money(availableBalance()) + '</strong></div><div class="list-item"><span>Em reservas</span><strong class="item-value">' + money(reserveTotal()) + '</strong></div>' + netWorthSparkline() + '</div><div class="panel"><div class="panel-heading"><div><h2 class="panel-title">Economia ao longo do tempo</h2><p class="panel-hint">Saldo mensal após despesas pagas</p></div></div>' + historySparkline() + '</div></section>';
  }
  function render() {
    document.getElementById("pageCrumb").textContent = pageNames[currentPage];
    document.title = pageNames[currentPage] + " — Meu Financeiro";
    document.querySelectorAll(".nav-item").forEach(function (item) {
      const isCurrent = item.dataset.page === currentPage;
      item.classList.toggle("active", isCurrent);
      if (isCurrent) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
    const page = { dashboard: dashboardPage, transactions: transactionPage, reserves: reservePage, goals: goalPage, planning: planPage, accounts: accountsPage, reports: reportPage }[currentPage];
    document.getElementById("pageContent").innerHTML = page();
  }
  function toast(message) { const region = document.getElementById("toastRegion"); const node = document.createElement("div"); node.className = "toast"; node.textContent = message; region.appendChild(node); setTimeout(function () { node.remove(); }, 3000); }
  function modal(title, subtitle, content, onSubmit, submitLabel) {
    const root = document.getElementById("modalRoot");
    root.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle"><div class="modal-head"><div><h2 id="modalTitle">' + title + '</h2><p>' + subtitle + '</p></div><button class="modal-close" type="button" aria-label="Fechar">×</button></div><form id="modalForm">' + content + '<div class="modal-footer"><button class="button button-secondary" type="button" data-close-modal>Cancelar</button><button class="button button-primary" type="submit">' + submitLabel + '</button></div></form></div>';
    root.querySelector(".modal-close").addEventListener("click", closeModal);
    root.querySelector("[data-close-modal]").addEventListener("click", closeModal);
    root.addEventListener("click", function (event) { if (event.target === root) closeModal(); }, { once: true });
    root.querySelector("form").addEventListener("submit", function (event) { event.preventDefault(); const formData = new FormData(event.currentTarget); if (onSubmit(formData) !== false) closeModal(); });
    const first = root.querySelector("input,select,textarea"); if (first) first.focus();
  }
  function closeModal() { document.getElementById("modalRoot").innerHTML = ""; }
  function field(label, name, type, options) {
    const id = "field-" + name;
    let control;
    if (type === "select") control = '<select class="form-control" id="' + id + '" name="' + name + '"' + (options.required ? " required" : "") + '>' + (options.placeholder ? '<option value="">' + options.placeholder + "</option>" : "") + options.values.map(function (value) { const item = typeof value === "string" ? { value: value, label: value } : value; return '<option value="' + escapeHtml(item.value) + '"' + (String(item.value) === String(options.value || "") ? " selected" : "") + '>' + escapeHtml(item.label) + "</option>"; }).join("") + "</select>";
    else if (type === "category") {
      const categories = Array.from(new Set(expenseCategories.concat(data.transactions.filter(isExpense).map(function (tx) { return tx.category; }).filter(Boolean))));
      control = '<input class="form-control" id="' + id + '" name="' + name + '" type="text" list="' + id + '-options" ' + (options.required ? "required " : "") + 'placeholder="' + escapeHtml(options.placeholder || "") + '" value="' + escapeHtml(options.value || "") + '"><datalist id="' + id + '-options">' + categories.map(function (category) { return '<option value="' + escapeHtml(category) + '"></option>'; }).join("") + "</datalist>";
    }
    else if (type === "textarea") control = '<textarea class="form-control textarea" id="' + id + '" name="' + name + '" placeholder="' + escapeHtml(options.placeholder || "") + '">' + escapeHtml(options.value || "") + '</textarea>';
    else control = '<input class="form-control" id="' + id + '" name="' + name + '" type="' + type + '" ' + (options.required ? "required " : "") + (options.min != null ? 'min="' + options.min + '" ' : "") + (options.step ? 'step="' + options.step + '" ' : "") + 'placeholder="' + escapeHtml(options.placeholder || "") + '" value="' + escapeHtml(options.value || "") + '">';
    return '<div class="form-field ' + (options.full ? "full" : "") + '"><label for="' + id + '">' + label + "</label>" + control + "</div>";
  }
  function addTransaction(type, transactionId) {
    const existing = transactionId ? data.transactions.find(function (tx) { return tx.id === transactionId; }) : null;
    if (existing) type = existing.type;
    const today = localDateKey(new Date());
    const categoryValues = type === "income" ? incomeCategories : expenseCategories;
    const extra = type === "income"
      ? field("Fonte de renda", "source", "text", { placeholder: "Ex.: Empresa, cliente", value: existing && existing.source })
      : field("Forma de pagamento", "payment", "select", { values: ["Pix", "Débito", "Crédito", "Dinheiro", "Transferência", "Boleto", "Outro"], value: existing && existing.payment }) +
        field("Tipo de despesa", "fixed", "select", { values: [{ value: "variable", label: "Variável" }, { value: "fixed", label: "Fixa" }], value: existing && existing.fixed }) +
        field("Número de parcelas", "installments", "number", { min: "1", step: "1", placeholder: "1", value: existing && existing.installments }) +
        field("Cartão de crédito", "cardId", "select", { values: [{ value: "", label: "Não vincular a um cartão" }].concat(data.cards.map(function (card) { return { value: card.id, label: card.name }; })), value: existing && existing.cardId });
    const fields = '<div class="form-grid">' +
      field("Descrição", "description", "text", { required: true, placeholder: type === "income" ? "Ex.: Salário mensal" : "Ex.: Conta de luz", value: existing && existing.description }) +
      field("Valor (R$)", "amount", "number", { required: true, min: "0.01", step: "0.01", placeholder: "0,00", value: existing && existing.amount }) +
      (type === "income" ? field("Tipo de receita", "category", "select", { required: true, values: categoryValues, value: existing && existing.category }) : field("Categoria", "category", "category", { required: true, placeholder: "Ex.: Moradia, alimentação", value: existing && existing.category })) +
      extra +
      field("Data", "date", "date", { required: true, value: existing ? existing.date : today }) +
      field("Status", "status", "select", { values: type === "income" ? [{ value: "received", label: "Recebido" }, { value: "pending", label: "Pendente" }] : [{ value: "paid", label: "Pago" }, { value: "pending", label: "Previsto / pendente" }], value: existing && existing.status }) +
      field("Recorrência", "recurrence", "select", { values: ["Não se repete", "Semanal", "Mensal", "Anual"], value: existing && existing.recurrence }) +
      field("Observações", "notes", "textarea", { full: true, placeholder: "Opcional", value: existing && existing.notes }) + "</div>";
    modal(existing ? "Editar lançamento" : type === "income" ? "Adicionar receita" : "Adicionar despesa", "Os valores ficam organizados pelo mês de referência.", fields, function (form) {
      const amount = Number(form.get("amount"));
      if (!Number.isFinite(amount) || amount <= 0) { toast("Informe um valor maior que zero."); return false; }
      const date = form.get("date");
      const transaction = { id: existing ? existing.id : uid(), type: type, description: form.get("description").trim(), amount: amount, category: form.get("category"), source: form.get("source") || "", payment: form.get("cardId") ? "Crédito" : form.get("payment") || "", cardId: form.get("cardId") || "", fixed: form.get("fixed") || "variable", installments: Number(form.get("installments") || 1), date: date, month: date.slice(0, 7), status: form.get("status"), recurrence: form.get("recurrence"), notes: form.get("notes") || "" };
      if (existing) {
        changeCardUsage(existing, -1);
        data.transactions[data.transactions.findIndex(function (tx) { return tx.id === existing.id; })] = transaction;
      } else data.transactions.push(transaction);
      changeCardUsage(transaction, 1);
      saveData(); render(); toast(existing ? "Lançamento atualizado." : type === "income" ? "Receita adicionada." : "Despesa adicionada.");
    }, existing ? "Salvar alterações" : "Salvar lançamento");
  }
  function addReserve() {
    modal("Criar caixinha", "Defina um objetivo e acompanhe seu progresso.", '<div class="form-grid">' + field("Nome da caixinha", "name", "text", { required: true, placeholder: "Ex.: Reserva de emergência" }) + field("Tipo", "kind", "select", { values: [{ value: "reserve", label: "Reserva financeira" }, { value: "investment", label: "Investimento" }] }) + field("Meta financeira (R$)", "target", "number", { min: "0", step: "0.01", placeholder: "0,00" }) + field("Saldo inicial (R$)", "balance", "number", { min: "0", step: "0.01", placeholder: "0,00" }) + field("Contribuição mensal (R$)", "monthly", "number", { min: "0", step: "0.01", placeholder: "0,00" }) + field("Prazo", "deadline", "date", {}) + "</div>", function (form) {
      const balance = Number(form.get("balance") || 0); const target = Number(form.get("target") || 0);
      const reserve = { id: uid(), name: form.get("name").trim(), kind: form.get("kind"), target: target, balance: 0, monthly: Number(form.get("monthly") || 0), deadline: form.get("deadline") || "", emoji: form.get("kind") === "investment" ? "↗" : "◉" };
      data.reserves.push(reserve); if (balance > 0) { reserve.balance = balance; data.reserveMoves.push({ id: uid(), reserveId: reserve.id, type: "deposit", amount: balance, date: localDateKey(new Date()) }); }
      saveData(); render(); toast("Caixinha criada.");
    }, "Criar caixinha");
  }
  function moveReserve(reserveId, type) {
    const reserve = data.reserves.find(function (item) { return item.id === reserveId; }); if (!reserve) return;
    const label = type === "deposit" ? "Depositar na reserva" : "Retirar da reserva";
    modal(label, escapeHtml(reserve.name) + " · transferências internas não alteram receitas ou despesas.", '<div class="form-grid">' + field("Valor (R$)", "amount", "number", { required: true, min: "0.01", step: "0.01", placeholder: "0,00" }) + field("Data", "date", "date", { required: true, value: localDateKey(new Date()) }) + "</div>", function (form) {
      const amount = Number(form.get("amount")); if (!Number.isFinite(amount) || amount <= 0) { toast("Informe um valor maior que zero."); return false; }
      if (type === "withdrawal" && amount > reserve.balance) { toast("O valor supera o saldo disponível nesta caixinha."); return false; }
      if (type === "deposit" && amount > Math.max(0, availableBalance())) { toast("O saldo disponível não é suficiente para este depósito."); return false; }
      reserve.balance += type === "deposit" ? amount : -amount;
      data.reserveMoves.push({ id: uid(), reserveId: reserve.id, type: type, amount: amount, date: form.get("date") });
      saveData(); render(); toast(type === "deposit" ? "Depósito registrado." : "Retirada registrada.");
    }, "Confirmar");
  }
  function addGoal(goalId) {
    const existing = data.goals.find(function (goal) { return goal.id === goalId; });
    const goal = existing || { id: uid(), name: "", target: 0, current: 0, monthly: 0, category: "Pessoal", emoji: "◎", deadline: "" };
    modal(existing ? "Editar meta" : "Nova meta financeira", "Acompanhe prazo, valor necessário e progresso do seu objetivo.", '<div class="form-grid">' + field("Nome da meta", "name", "text", { required: true, placeholder: "Ex.: Juntar R$ 5.000" }) + field("Categoria", "category", "select", { values: ["Reserva", "Compra", "Viagem", "Investimento", "Pessoal"] }) + field("Valor desejado (R$)", "target", "number", { required: true, min: "0.01", step: "0.01", placeholder: "0,00" }) + field("Já guardado (R$)", "current", "number", { min: "0", step: "0.01", placeholder: "0,00" }) + field("Quanto guardar por mês (R$)", "monthly", "number", { min: "0", step: "0.01", placeholder: "0,00" }) + field("Prazo", "deadline", "date", {}) + "</div>", function (form) {
      goal.name = form.get("name").trim(); goal.category = form.get("category"); goal.target = Number(form.get("target")); goal.current = Number(form.get("current") || 0); goal.monthly = Number(form.get("monthly") || 0); goal.deadline = form.get("deadline") || "";
      if (!existing) data.goals.push(goal); saveData(); render(); toast(existing ? "Meta atualizada." : "Meta criada.");
    }, existing ? "Salvar alterações" : "Criar meta");
  }
  function addCard(cardId) {
    const existing = data.cards.find(function (card) { return card.id === cardId; });
    const card = existing || { id: uid() };
    modal(existing ? "Editar cartão" : "Adicionar cartão", "Acompanhe limite, vencimento e situação da fatura.", '<div class="form-grid">' + field("Nome do cartão", "name", "text", { required: true, placeholder: "Ex.: Cartão principal", value: existing && existing.name }) + field("Limite total (R$)", "limit", "number", { min: "0", step: "0.01", placeholder: "0,00", value: existing && existing.limit }) + field("Limite utilizado (R$)", "used", "number", { min: "0", step: "0.01", placeholder: "0,00", value: existing && existing.used }) + field("Valor da fatura atual (R$)", "invoiceAmount", "number", { min: "0", step: "0.01", placeholder: "0,00", value: existing && existing.invoiceAmount }) + field("Situação da fatura", "invoiceStatus", "select", { values: [{ value: "open", label: "Aberta" }, { value: "closed", label: "Fechada" }], value: existing && existing.invoiceStatus }) + field("Dia de fechamento", "closingDay", "number", { min: "1", step: "1", placeholder: "Ex.: 3", value: existing && existing.closingDay }) + field("Dia do vencimento", "dueDay", "number", { min: "1", step: "1", placeholder: "Ex.: 10", value: existing && existing.dueDay }) + "</div>", function (form) {
      card.name = form.get("name").trim(); card.limit = Number(form.get("limit") || 0); card.used = Number(form.get("used") || 0); card.invoiceAmount = Number(form.get("invoiceAmount") || 0); card.invoiceStatus = form.get("invoiceStatus") || "open"; card.closingDay = form.get("closingDay") || ""; card.dueDay = form.get("dueDay") || "";
      if (existing) { data.cards[data.cards.findIndex(function (item) { return item.id === existing.id; })] = card; } else data.cards.push(card);
      saveData(); render(); toast(existing ? "Cartão atualizado." : "Cartão adicionado.");
    }, existing ? "Salvar cartão" : "Adicionar cartão");
  }
  function addRecurring() {
    modal("Adicionar conta recorrente", "Organize assinaturas e pagamentos que se repetem.", '<div class="form-grid">' + field("Nome da conta", "name", "text", { required: true, placeholder: "Ex.: Internet" }) + field("Valor mensal (R$)", "amount", "number", { required: true, min: "0.01", step: "0.01", placeholder: "0,00" }) + field("Categoria", "category", "select", { values: expenseCategories }) + field("Dia do vencimento", "dueDay", "number", { min: "1", step: "1", placeholder: "Ex.: 10" }) + "</div>", function (form) {
      const amount = Number(form.get("amount")); if (!Number.isFinite(amount) || amount <= 0) { toast("Informe um valor maior que zero."); return false; }
      data.recurring.push({ id: uid(), name: form.get("name").trim(), amount: amount, category: form.get("category"), dueDay: form.get("dueDay") || "" }); saveData(); render(); toast("Conta recorrente adicionada.");
    }, "Salvar conta");
  }
  function deleteById(collection, id, label) {
    const item = data[collection].find(function (entry) { return entry.id === id; }); if (!item) return;
    if (!window.confirm("Excluir " + label + "? Esta ação não pode ser desfeita.")) return;
    if (collection === "transactions") changeCardUsage(item, -1);
    if (collection === "cards") data.transactions.forEach(function (tx) { if (tx.cardId === id) tx.cardId = ""; });
    if (collection === "reserves") data.reserveMoves = data.reserveMoves.filter(function (move) { return move.reserveId !== id; });
    data[collection] = data[collection].filter(function (entry) { return entry.id !== id; }); saveData(); render(); toast(label.charAt(0).toUpperCase() + label.slice(1) + " excluído(a).");
  }
  function setSidebarOpen(open) {
    document.getElementById("sidebar").classList.toggle("open", open);
    document.getElementById("mobileMenu").setAttribute("aria-expanded", String(open));
  }
  document.addEventListener("click", function (event) {
    const pageButton = event.target.closest("[data-page]");
    if (pageButton) { event.preventDefault(); currentPage = pageButton.dataset.page; searchQuery = ""; render(); setSidebarOpen(false); return; }
    const actionButton = event.target.closest("[data-action]");
    if (actionButton) {
      const action = actionButton.dataset.action;
      if (action === "add-income") addTransaction("income");
      else if (action === "add-expense") addTransaction("expense");
      else if (action === "add-reserve") addReserve();
      else if (action === "move-reserve") moveReserve(actionButton.dataset.id, actionButton.dataset.move);
      else if (action === "add-goal") addGoal();
      else if (action === "edit-goal") addGoal(actionButton.dataset.id);
      else if (action === "add-card") addCard();
      else if (action === "edit-card") addCard(actionButton.dataset.id);
      else if (action === "add-recurring") addRecurring();
      return;
    }
    const tx = event.target.closest("[data-delete-tx]"); if (tx) { deleteById("transactions", tx.dataset.deleteTx, "lançamento"); return; }
    const editTransaction = event.target.closest("[data-edit-tx]"); if (editTransaction) { const transaction = data.transactions.find(function (item) { return item.id === editTransaction.dataset.editTx; }); if (transaction) addTransaction(transaction.type, transaction.id); return; }
    const reserve = event.target.closest("[data-delete-reserve]"); if (reserve) { deleteById("reserves", reserve.dataset.deleteReserve, "caixinha"); return; }
    const goal = event.target.closest("[data-delete-goal]"); if (goal) { deleteById("goals", goal.dataset.deleteGoal, "meta"); return; }
    const card = event.target.closest("[data-delete-card]"); if (card) { deleteById("cards", card.dataset.deleteCard, "cartão"); return; }
    const recurring = event.target.closest("[data-delete-recurring]"); if (recurring) { deleteById("recurring", recurring.dataset.deleteRecurring, "conta recorrente"); }
  });
  document.addEventListener("change", function (event) {
    if (event.target.matches("[data-month-select]")) { selectedMonth = event.target.value; render(); }
  });
  document.addEventListener("input", function (event) {
    if (event.target.id === "txSearch") { const position = event.target.selectionStart; searchQuery = event.target.value; const table = event.target.closest(".panel").querySelector("tbody"); table.innerHTML = transactionRows(txByMonth(selectedMonth).filter(function (tx) { return (tx.description + " " + (tx.category || "")).toLowerCase().includes(searchQuery.toLowerCase()); })); event.target.setSelectionRange(position, position); }
    if (event.target.matches(".plan-input")) {
      const plan = data.plans[selectedMonth] || { salary: "", extra: "", expensePlan: "", reservePlan: "", savingsGoal: "" };
      plan[event.target.dataset.plan] = event.target.value; data.plans[selectedMonth] = plan; saveData();
      const plannedIncome = Number(plan.salary || 0) + Number(plan.extra || 0);
      const plannedBalance = plannedIncome - Number(plan.expensePlan || 0) - Number(plan.reservePlan || 0);
      const cells = document.querySelectorAll(".planning-summary .planning-cell strong");
      if (cells.length === 4) { cells[0].textContent = money(plannedIncome); cells[3].textContent = money(plannedBalance); }
    }
  });
  document.getElementById("mobileMenu").addEventListener("click", function () { setSidebarOpen(!document.getElementById("sidebar").classList.contains("open")); });
  document.addEventListener("click", function (event) { if (event.target.id === "sidebarOverlay") setSidebarOpen(false); });
  document.addEventListener("keydown", function (event) { if (event.key === "Escape") { closeModal(); setSidebarOpen(false); } });
  document.getElementById("todayLabel").textContent = new Intl.DateTimeFormat("pt-BR", { day: "numeric", month: "long", year: "numeric" }).format(currentDate);
  configureAuth();
}());
