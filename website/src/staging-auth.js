import { supabase } from './supabase.js'

export const secureDashboard = import.meta.env.VITE_SECURE_TELEMETRY_DASHBOARD === 'true'

export async function authorizeDashboard() {
  if (!secureDashboard) return null
  const root = document.querySelector('#app')
  const { data } = await supabase.auth.getSession()
  let session = data.session
  if (session) {
    const verified = await supabase.auth.getUser()
    if (verified.error || verified.data.user?.id !== session.user.id || verified.data.user?.is_anonymous) session = null
  }
  if (!session) {
    root.innerHTML = `
      <main class="page"><h1>Sign in to DriveSense</h1><form>
        <label>Email <input name="email" type="email" autocomplete="username" required></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
        <button type="submit">Sign in</button><p role="status"></p>
      </form></main>`
    session = await new Promise(resolve => {
      const form = root.querySelector('form')
      form.addEventListener('submit', async e => {
        e.preventDefault()
        const submit = form.querySelector('button')
        if (submit.disabled) return
        submit.disabled = true
        try {
          const { data, error } = await supabase.auth.signInWithPassword({
            email: form.elements.email.value.trim(), password: form.elements.password.value,
          })
          if (error || !data.session || data.session.user.is_anonymous) throw Error()
          resolve(data.session)
        } catch {
          form.querySelector('[role=status]').textContent = 'Could not sign in.'
          submit.disabled = false
        } finally { form.elements.password.value = '' }
      })
    })
  }
  await supabase.realtime.setAuth(session.access_token)
  const user = session.user.id
  let resetting = false
  function reset() {
    if (resetting) return
    resetting = true
    root.replaceChildren()
    // A fresh document clears the existing dashboard stores, plots and caches.
    void supabase.removeAllChannels().finally(() => location.reload())
  }
  supabase.auth.onAuthStateChange((event, next) => {
    setTimeout(() => {
      if (event === 'SIGNED_OUT' || !next || next.user.id !== user) reset()
      else if (event === 'TOKEN_REFRESHED') void supabase.realtime.setAuth(next.access_token).catch(reset)
    }, 0)
  })
  return async () => {
    root.replaceChildren()
    await supabase.removeAllChannels()
    const { error } = await supabase.auth.signOut({ scope: 'local' })
    if (!error) reset()
    else {
      root.textContent = 'Could not sign out. Close this dashboard before sharing this browser.'
    }
  }
}
