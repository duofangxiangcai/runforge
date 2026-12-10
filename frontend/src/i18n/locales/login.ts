import type { LocaleModule } from '../types'

const login: LocaleModule = {
  en: {
    login: {
      // 未翻译（有意为之）：产品名称在三种语言中保持一致。
      title: 'Workbench',
      subtitle: 'Sign in to continue',
      username: 'Username',
      password: 'Password',
      signIn: 'Sign in',
      usernameRequired: 'Enter your username.',
      passwordRequired: 'Enter your password.',
      invalid: 'Invalid username or password.',
      rateLimited: 'Too many failed sign-in attempts. Try again in {minutes} min.',
      rateLimitedNoTime: 'Too many failed sign-in attempts. Try again later.',
      unavailable: 'The server could not be reached. Try again in a moment.',
      signInWithMicrosoft: 'Sign in with Microsoft',
      ssoDenied: 'Your Microsoft account is not allowed to sign in here.',
      ssoFailed: 'Sign-in could not be completed. Try again.',
      or: 'or',
      ssoCompleting: 'Completing sign-in…',
      entering: 'Signing you in…',
    },
  },
  de: {
    login: {
      // 未翻译（有意为之）：产品名称在三种语言中保持一致。
      title: 'Workbench',
      subtitle: 'Zum Fortfahren anmelden',
      username: 'Benutzername',
      password: 'Passwort',
      signIn: 'Anmelden',
      usernameRequired: 'Geben Sie Ihren Benutzernamen ein.',
      passwordRequired: 'Geben Sie Ihr Passwort ein.',
      invalid: 'Ungültiger Benutzername oder Passwort.',
      rateLimited:
        'Zu viele fehlgeschlagene Anmeldeversuche. Versuchen Sie es in {minutes} Min. erneut.',
      rateLimitedNoTime:
        'Zu viele fehlgeschlagene Anmeldeversuche. Versuchen Sie es später erneut.',
      unavailable: 'Der Server ist nicht erreichbar. Versuchen Sie es gleich noch einmal.',
      signInWithMicrosoft: 'Mit Microsoft anmelden',
      ssoDenied: 'Ihr Microsoft-Konto ist hier nicht zur Anmeldung berechtigt.',
      ssoFailed: 'Die Anmeldung konnte nicht abgeschlossen werden. Versuchen Sie es erneut.',
      or: 'oder',
      ssoCompleting: 'Anmeldung wird abgeschlossen…',
      entering: 'Anmeldung läuft…',
    },
  },
  zh: {
    login: {
      // 未翻译（有意为之）：产品名称在三种语言中保持一致。
      title: 'Workbench',
      subtitle: '登录以继续',
      username: '用户名',
      password: '密码',
      signIn: '登录',
      usernameRequired: '请输入用户名。',
      passwordRequired: '请输入密码。',
      invalid: '用户名或密码无效。',
      rateLimited: '登录失败次数过多，请 {minutes} 分钟后再试。',
      rateLimitedNoTime: '登录失败次数过多，请稍后再试。',
      unavailable: '无法连接服务器，请稍后重试。',
      signInWithMicrosoft: '使用 Microsoft 登录',
      ssoDenied: '您的 Microsoft 账号无权登录此系统。',
      ssoFailed: '无法完成登录，请重试。',
      or: '或',
      ssoCompleting: '正在完成登录…',
      entering: '正在进入工作台…',
    },
  },
}

export default login
