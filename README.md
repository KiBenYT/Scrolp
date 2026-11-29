# Scrolp

**Scrolp** é uma plataforma open-source leve, rápida e sem bloat para vídeos curtos verticais no estilo TikTok — pronta para rodar em hospedagens Node.js (como **Wispbyte**), navegadores desktop/mobile (`index.html`), GitHub Pages e aplicativos Android em WebView/Capacitor/Cordova (`mobile.html`).

> Licença recomendada: **MIT**

---

## ✨ Funcionalidades Implementadas

- **Autenticação Simples & Perfil**
  - Cadastro e login exigindo apenas `@username` único e senha (com hash seguro via `crypto.scrypt` + salt aleatório e tokens persistidos).
  - Edição de perfil com upload real de foto de avatar (`/uploads/avatars`) ou URL externa, nome de exibição (`displayName`) e bio curta.
  - Visualização de perfil próprio e de outros criadores com contadores de **Seguindo**, **Seguidores** e **Curtidas**, além das abas **Meus Vídeos** e **Vídeos Salvos**.

- **Feed Vertical Estilo TikTok**
  - Abas **Para Você** e **Seguindo**.
  - Scroll vertical com `scroll-snap-type: y mandatory`, autoplay/pause automático via `IntersectionObserver`, controle de som global, barra de progresso clicável e botões laterais de perfil/seguir, curtir, comentar, salvar e compartilhar.

- **Upload de Vídeos da Galeria (Máx. 120 segundos)**
  - Upload real via `multipart/form-data` (`multer`) salvo em `/uploads/videos` (sem Base64 no JSON, preservando RAM).
  - Validação dupla de duração **≤ 120 segundos** e formato (`.mp4`, `.webm`, `.mov`):
    - No frontend (`<video>` `loadedmetadata` antes do envio, com preview e barra de progresso real).
    - No backend (leitura binária direta de cabeçalhos MP4/MOV `mvhd` e WebM EBML em Node.js puro).

- **DMs Mútuas com Compartilhamento de Vídeos**
  - Lista e libera chat direto **apenas entre usuários que se seguem mutuamente** (você segue a pessoa e ela segue você de volta).
  - Envio de mensagens de texto e compartilhamento direto de vídeos do feed com mensagem personalizada e card clicável na conversa.

- **Notificações do Sistema (Broadcast Admin)**
  - Rota protegida por `ADMIN_KEY` (`POST /api/admin/broadcast`) para enviar avisos globais para todos os usuários do Scrolp.
  - Script Windows pronto para uso: [`notificar_todos.bat`](./notificar_todos.bat).

- **Versão Dedicada para APK (`mobile.html`)**
  - Layout `100dvh` mobile-first com suporte a `env(safe-area-inset-top)` e `env(safe-area-inset-bottom)`.
  - Prevenção de pull-to-refresh acidental no WebView, banner de reconexão caso o servidor esteja offline e gesto de **duplo toque para curtir com coração animado**.

---

## 📁 Estrutura do Projeto

```text
Scrolp/
├── server.js            # Backend Node.js + Express + Multer + Persistência JSON
├── package.json         # Dependências e scripts npm
├── index.html           # Frontend Web completo (Desktop e Mobile Web)
├── mobile.html          # Frontend dedicado para empacotamento em APK (Capacitor/Cordova)
├── notificar_todos.bat  # Script Windows para envio de notificações globais via ADMIN_KEY
├── README.md            # Documentação do projeto
├── .gitignore           # Ignora node_modules, uploads, data e .env
├── data/                # Criado automaticamente ao iniciar (db.json)
└── uploads/             # Criado automaticamente ao iniciar
    ├── videos/          # Arquivos reais .mp4 / .webm / .mov
    └── avatars/         # Imagens reais de avatar
```

---

## 🚀 Instalação e Execução

### Pré-requisitos
- **Node.js 18+** instalado.

### 1. Instalar dependências
No diretório raiz do projeto:
```bash
npm install
```

### 2. Configurar variáveis (opcional / produção)
Você pode editar diretamente as constantes no topo do [`server.js`](./server.js) ou criar um arquivo `.env`:
```env
PORT=3000
ADMIN_KEY=scrolp-admin-secret-2026
```

> ⚠️ **Importante:** Troque a `ADMIN_KEY` padrão antes de colocar seu servidor em produção na Wispbyte!

### 3. Iniciar o servidor
```bash
npm start
```
O servidor subirá em `http://localhost:3000` (ou na porta definida em `process.env.PORT`) e criará automaticamente as pastas `/data`, `/uploads`, `/uploads/videos` e `/uploads/avatars`.

---

## 🌐 Hospedagem (Wispbyte + GitHub Pages) & APK (`mobile.html`)

1. **Backend na Wispbyte:**
   - Suba `server.js`, `package.json` (e opcionalmente `index.html`) para sua instância Node.js na Wispbyte.
   - Configure a variável `ADMIN_KEY` no painel ou `.env`.
   - Execute `npm install` e `npm start`.

2. **Frontend no GitHub Pages (`index.html`):**
   - No topo do `<script>` em `index.html`, ajuste a constante `API_URL` para a URL do seu servidor na Wispbyte (ex.: `const API_URL = 'https://seu-app.wispbyte.app';`) caso esteja hospedando o HTML separado do backend.

3. **Empacotamento em APK (`mobile.html`):**
   - No topo do `<script>` em `mobile.html`, configure `WISPBYTE_URL` com o endereço público do seu backend na Wispbyte.
   - Copie `mobile.html` como `index.html` dentro da pasta `www/` (Cordova) ou `dist/` (Capacitor) e gere o APK Android normalmente.

---

## 📢 Enviando Notificações Globais (`notificar_todos.bat`)

1. Edite as duas linhas iniciais de [`notificar_todos.bat`](./notificar_todos.bat) se necessário:
   ```bat
   set "SERVER_URL=http://localhost:3000"
   set "ADMIN_KEY=scrolp-admin-secret-2026"
   ```
2. Dê um duplo clique em `notificar_todos.bat` (ou execute pelo CMD).
3. Digite o **título** e a **mensagem** — o script usa o `curl.exe` nativo do Windows com UTF-8 (`chcp 65001`) e exibe a confirmação na tela. Todos os usuários verão o aviso na aba **Inbox → Notificações do Sistema**.

---

## 🤝 Como Contribuir

Contribuições são muito bem-vindas!

1. Faça um **Fork** deste repositório.
2. Crie uma branch para sua melhoria:
   ```bash
   git checkout -b feat/minha-melhoria
   ```
3. Faça commit das suas alterações:
   ```bash
   git commit -m "feat: adiciona minha melhoria"
   ```
4. Envie para o seu fork (`git push origin feat/minha-melhoria`) e abra um **Pull Request**.

---

## 📄 Licença

Distribuído sob a licença **MIT**. Sinta-se livre para usar, modificar e distribuir mantendo os créditos originais.
