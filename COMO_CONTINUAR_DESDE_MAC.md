# Continuar desarrollando APERFY desde macOS

## 1. Requisitos

Instala Node.js usando Homebrew:

```bash
brew install node
```

Comprueba que esté instalado:

```bash
node --version
npm --version
```

## 2. Clonar el proyecto

```bash
git clone https://github.com/optimusreframe/APERFY.git
cd APERFY
npm install
```

El repositorio correcto es:

```text
https://github.com/optimusreframe/APERFY.git
```

## 3. Configuración local

Crea el archivo local de variables:

```bash
cp .env.example .env
```

Edita `.env` y agrega al menos la configuración pública de Supabase:

```env
VITE_SUPABASE_URL=https://xftxyvgplghnelawkhvl.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=TU_CLAVE_PUBLICA_DE_SUPABASE
VITE_SITE_URL=https://aperfy.kpwr.dev
```

No agregues `.env` a Git. Nunca subas credenciales privadas, tokens o API keys al repositorio.

Las credenciales privadas de OpenRouter, Firecrawl, Telegram, Resend y otros servicios deben mantenerse en Supabase Edge Functions o Vercel.

## 4. Ejecutar APERFY localmente

```bash
npm run dev
```

Abre en el navegador:

```text
http://localhost:8080
```

## 5. Flujo diario de trabajo

Antes de comenzar:

```bash
git pull origin main
```

Después de editar:

```bash
npm run build
git status
git add .
git commit -m "describe claramente el cambio"
git push origin main
```

Cada push a `main` activa el deploy automático conectado con Vercel.

## 6. Comprobar la conexión con GitHub

```bash
git remote -v
git status
git log -1 --oneline
```

El remoto debe mostrar:

```text
origin  https://github.com/optimusreframe/APERFY.git
```

La rama principal es:

```text
main
```

## 7. Reglas importantes

- Trabaja siempre sobre `main` salvo que se cree una rama específica.
- Ejecuta `git pull origin main` antes de comenzar.
- Ejecuta `npm run build` antes de hacer push.
- No subas `.env`, credenciales ni tokens.
- No edites directamente producción para cambios de código.
- Las migraciones de Supabase deben quedar guardadas en `supabase/migrations/`.
- Los cambios enviados a `main` serán desplegados automáticamente por Vercel.

## 8. Estado de producción

Sitio público:

```text
https://aperfy.kpwr.dev
```

Proyecto Supabase:

```text
https://supabase.com/dashboard/project/xftxyvgplghnelawkhvl
```

