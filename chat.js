'use strict';
// Simple DM chat using Supabase tables: conversations, conversation_members, messages
// Requires you to create tables and RLS (SQL provided in README section below).

(function(){
  const $ = (s, r=document) => r.querySelector(s);
  const $$ = (s, r=document) => Array.from(r.querySelectorAll(s));

  // UI elements (exist on every page we inject chat markup)
  const fab = document.getElementById('headerChat');
  const drawer = document.getElementById('chatDrawer');
  const closeBtn = document.getElementById('chatClose');
  const convoList = document.getElementById('chatConvos');
  const thread = document.getElementById('chatThread');
  const input = document.getElementById('chatInput');
  const sendBtn = document.getElementById('chatSend');
  const errorEl = document.getElementById('chatError');
  const startForm = document.getElementById('chatStartForm');
  const startEmail = document.getElementById('chatStartEmail');
  const chatTitle = document.getElementById('chatTitle');
  const userSearch = document.getElementById('chatUserSearch');
  const userResults = document.getElementById('chatUserResults');

  if (!fab || !drawer) return; // page may not have chat shell

  let currentUser = null;
  let currentConvoId = null;
  let messageSub = null;

  function openDrawer(){ drawer.classList.add('open'); refresh(); }
  function closeDrawer(){ drawer.classList.remove('open'); }

  fab.addEventListener('click', openDrawer);
  closeBtn?.addEventListener('click', closeDrawer);

  async function getUser(){
    const client = window.ensureSb && window.ensureSb();
    if (!client) return null;
    const { data } = await client.auth.getUser();
    return data.user;
  }

  async function refresh(){
    currentUser = await getUser();
    if (!currentUser){
      convoList.innerHTML = '<div class="chat-empty">Please sign in to use chat.</div>';
      thread.innerHTML = '';
      return;
    }
    await loadConversations();
    if (currentConvoId) await loadThread(currentConvoId);
  }

  function fmtTime(ts){
    const d = new Date(ts);
    return d.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'});
  }

  async function loadConversations(){
    const sb = window.ensureSb();
    // Join with profiles for other participant (optional if available)
    const { data: convos, error } = await sb
      .from('conversations_view')
      .select('*')
      .order('updated_at', { ascending: false });
    if (error){
      convoList.innerHTML = `<div class="chat-empty">${error.message}</div>`;
      return;
    }
    if (!convos || !convos.length){
      convoList.innerHTML = '<div class="chat-empty">No conversations yet. Start one below.</div>';
      return;
    }
    convoList.innerHTML = '';
    for (const c of convos){
      const li = document.createElement('button');
      li.className = 'chat-convo';
      // Fetch peer profile for display (best-effort)
      let name = c.other_email || 'Conversation';
      let avatarText = name?.[0]?.toUpperCase() || '?';
      try {
        if (c.other_email){
          const { data: prof } = await sb.from('profiles').select('display_name, avatar_url, email').eq('email', c.other_email).maybeSingle();
          if (prof){ name = prof.display_name || prof.email || name; avatarText = (prof.display_name||prof.email||'?').slice(0,1).toUpperCase(); }
        }
      } catch {}
      li.innerHTML = `<div class=\"chat-avatar\">${avatarText}</div><div><div class=\"chat-name\">${name}</div><div class=\"chat-sub\"></div></div>`;
      li.addEventListener('click', ()=> openConversation(c.id, name));
      convoList.appendChild(li);
    }
    // If nothing selected yet, auto-open the most recent conversation
    if (!currentConvoId && convos.length){
      const first = convos[0];
      const title = first.other_email || first.title || 'Conversation';
      await openConversation(first.id, title);
    }
  }

  async function loadThread(convoId){
    const sb = window.ensureSb();
    const { data: msgs, error } = await sb
      .from('messages')
      .select('*')
      .eq('conversation_id', convoId)
      .order('created_at', { ascending: true });
    if (error){ thread.innerHTML = `<div class="chat-empty">${error.message}</div>`; return; }
    renderThread(msgs||[]);
    thread.scrollTop = thread.scrollHeight;
    subscribeMessages(convoId);
  }

  function renderThread(msgs){
    thread.innerHTML = '';
    msgs.forEach(m => {
      const mine = m.sender_id === currentUser?.id;
      const div = document.createElement('div');
      div.className = `msg ${mine ? 'mine' : ''}`;
      div.innerHTML = `<div class="bubble">${escapeHtml(m.content)}</div><div class="time">${fmtTime(m.created_at)}</div>`;
      thread.appendChild(div);
    });
    thread._msgs = msgs;
  }

  function escapeHtml(s=''){
    return s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;','\'':'&#39;'}[c]));
  }

  function subscribeMessages(convoId){
    const sb = window.ensureSb();
    if (messageSub){ sb.removeChannel(messageSub); messageSub = null; }
    messageSub = sb.channel('room_'+convoId)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: 'conversation_id=eq.'+convoId }, payload => {
        renderThread([...(thread._msgs||[]), payload.new]);
        thread._msgs = [...(thread._msgs||[]), payload.new];
        thread.scrollTop = thread.scrollHeight;
      })
      .subscribe();
  }

  async function openConversation(id, title){
    currentConvoId = id;
    chatTitle.textContent = title || 'Conversation';
    await loadThread(id);
  }

  // Create a 1:1 conversation by recipient email if it doesn't exist
  async function createOrOpenByEmail(email){
    const sb = window.ensureSb();
    const user = await getUser();
    if (!user){ document.dispatchEvent(new CustomEvent('open-auth')); return; }
    // Call RPC that returns existing 1:1 or creates one
    const { data, error } = await sb.rpc('ensure_dm_conversation', { peer_email: email });
    if (error){ alert(error.message); return; }
    await loadConversations();
    await openConversation(data.id, data.title || email);
  }

  startForm?.addEventListener('submit', async (e)=>{
    e.preventDefault();
    const email = (startEmail.value||'').trim();
    if (!email) return;
    await createOrOpenByEmail(email);
    startEmail.value='';
  });

  // Live user search
  let searchTimer = null;
  userSearch?.addEventListener('input', ()=>{
    clearTimeout(searchTimer);
    const q = (userSearch.value||'').trim();
    if (!q){ userResults.hidden = true; userResults.innerHTML=''; return; }
    searchTimer = setTimeout(()=> searchUsers(q), 250);
  });

  async function searchUsers(q){
    const sb = window.ensureSb();
    // Search by email or display_name (case-insensitive ilike)
    const { data, error } = await sb
      .from('profiles')
      .select('email, display_name, avatar_url')
      .or(`email.ilike.%${q}%,display_name.ilike.%${q}%`)
      .limit(10);
    if (error){ userResults.hidden=true; return; }
    userResults.innerHTML = '';
    (data||[]).forEach(p => {
      const item = document.createElement('div');
      item.className = 'chat-result';
      const letter = (p.display_name||p.email||'?').slice(0,1).toUpperCase();
      item.innerHTML = `<div class=\"chat-avatar\">${letter}</div><div><div class=\"chat-name\">${p.display_name||p.email}</div><div class=\"chat-email\">${p.email}</div></div>`;
      item.addEventListener('click', async ()=>{
        userResults.hidden = true; userResults.innerHTML=''; userSearch.value='';
        await createOrOpenByEmail(p.email);
      });
      userResults.appendChild(item);
    });
    userResults.hidden = !(data&&data.length);
  }

  sendBtn?.addEventListener('click', sendMessage);
  input?.addEventListener('keydown', (e)=>{
    if (e.key === 'Enter' && !e.shiftKey){ e.preventDefault(); sendMessage(); }
  });

  async function sendMessage(){
    const sb = window.ensureSb();
    const content = (input.value||'').trim();
    if (!content) return;
    if (!currentConvoId){ if (errorEl) errorEl.textContent = 'Select or start a conversation first.'; return; }
    if (errorEl) errorEl.textContent = '';
    sendBtn.disabled = true;
    const { data: userData } = await sb.auth.getUser();
    const uid = userData?.user?.id;
    if (!uid){
      sendBtn.disabled = false;
      if (errorEl) errorEl.textContent = 'Please sign in to send messages.';
      try { document.dispatchEvent(new CustomEvent('open-auth')); } catch {}
      return;
    }
    // Optimistic append
    const optimistic = { conversation_id: currentConvoId, sender_id: uid, content, created_at: new Date().toISOString() };
    const prev = thread._msgs || [];
    renderThread([...prev, optimistic]);
    thread.scrollTop = thread.scrollHeight;
    const { error } = await sb.from('messages').insert({ conversation_id: currentConvoId, content, sender_id: uid });
    if (error){ console.error(error); if (errorEl) errorEl.textContent = error.message; }
    input.value = '';
    sendBtn.disabled = false;
    // optimistic: append locally
    // will also arrive via realtime
  }

  // Expose a helper to start a chat with an email from other parts of the app
  window.startChatWithEmail = createOrOpenByEmail;

  // Init
  refresh();
})();
