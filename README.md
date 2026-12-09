
# ⚡ OmniBrief
### **Transform Hours of Content into Instant Insights**

[![CI Build & Test](https://github.com/Ayushyadav2830/Omnibrief/actions/workflows/ci.yml/badge.svg)](https://github.com/Ayushyadav2830/Omnibrief/actions) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![Live Demo](https://img.shields.io/badge/Live_Demo-Vercel-000000?style=flat&logo=vercel)](https://omnibrief-nine.vercel.app)

![OmniBrief Banner](public/dashboard-preview.png)

> 🚀 **Live Demo**: [https://omnibrief-nine.vercel.app](https://omnibrief-nine.vercel.app)  
> **OmniBrief** is a premium, AI-powered intelligence dashboard that analyzes your documents, images, audio, and videos to provide actionable summaries, key takeaways, and deep insights.

---

## ✨ Why OmniBrief?

OmniBrief isn't just a summarizer; it's your personal AI research assistant. By combining the speed of **Groq** with the deep multimodal understanding of **Google Gemini (3.6 Flash / 1.5)**, we deliver results that are both fast and accurate.

### 🌟 Key Features

#### 📂 **Multi-Format Intelligence**
- **📄 Documents**: Support for PDF, DOCX, PPTX, XLSX, ODT, ODS, ODP, RTF, EPUB, TXT, CSV, Markdown, HTML, JSON, and XML.
- **🎥 Media**: Advanced analysis for Audio (MP3, WAV, M4A) and Video (MP4, MOV, AVI).
- **🖼️ Images**: Extracts insights from charts, diagrams, screenshots, and handwritten notes.
- **🔗 Web & YouTube**: Paste any valid YouTube URL for instant video analysis—no manual download required.

#### 🧠 **Advanced Dual-AI Engine**
- **Google Gemini 3.6 Flash**: Powers deep media & vision understanding, enabling **Speaker Identification**, **Smart Chapters**, and complex visual analysis.
- **Groq (Llama & Whisper `large-v3-turbo`)**: Delivers lightning-fast text summaries and robust audio transcription (up to 24MB compressed).

#### 🛠️ **Smart Processing Pipeline**
- **Auto-Optimization**: Automatically converts/compresses audio & video (16kHz mono 32kbps MP3) within the 240s media processing budget (documents stay on the 50s budget; Vercel Hobby functions support up to 300s).
- **Robust Fallbacks**: Intelligent routing ensures your task completes even if primary AI services are busy.

#### 💎 **Premium Experience**
- **Glassmorphism UI**: A stunning, modern interface designed for focus.
- **Interactive History**: revisited your past analyses with a single click.
- **Structured Insights**: Data is presented in clean, copy-paste-ready formats.

---

## 🚀 Quick Start Guide

Follow these simple steps to get OmniBrief running locally.

### 1️⃣ Prerequisites
Ensure you have the following installed:
- **[Node.js](https://nodejs.org/)** (v26.x; required by the document extraction runtime)
- **yt-dlp** (Essential for YouTube processing)
   ```bash
   pip install -U yt-dlp
   # or refer to https://github.com/yt-dlp/yt-dlp for your OS
   ```
- **FFmpeg** (For media processing)
  - Ensure `ffmpeg` is added to your system PATH.

### 2️⃣ Installation

Clone the repository and install dependencies:

```bash
git clone https://github.com/Ayushyadav2830/Omnibrief.git
cd omnibrief
npm install
```

### 3️⃣ Configuration

Create a `.env.local` file in the root directory to store your secrets.

```bash
# copy the example file
cp .env.local.example .env.local
```

**Add your API Keys:**

```env
# 1. PostgreSQL Database (Required - e.g. Neon free tier pooled connection string)
# Create a free project at https://neon.tech -> Connect -> Pooled connection
# Add DATABASE_URL to .env.local and Vercel (Production, Preview, Development)
DATABASE_URL=postgresql://user:password@ep-example-pooler.region.aws.neon.tech/neondb?sslmode=require

# 2. Groq API Key (Required for Text/Llama)
# Get it here: https://console.groq.com/keys
GROQ_API_KEY=your_groq_api_key_here

# 3. Google Gemini API Key (Recommended for Advanced Media Features)
# Get it here: https://aistudio.google.com/app/apikey
GOOGLE_AI_API_KEY=your_gemini_api_key_here

# 4. Security (Generate a random string for sessions)
JWT_SECRET=your_random_secret_string
NEXT_PUBLIC_APP_URL=http://localhost:3000
```

Apply the PostgreSQL schema before starting the app:

```bash
npm run db:migrate
```

### 4️⃣ Run the Application

Start the development server:

```bash
npm run dev
```

### 5️⃣ Run Unit Tests

Execute the Vitest suite to verify environment validation, rate limiting, authentication, and database logic:

```bash
npm test
```

---

## 🏗️ Architecture & Request Flow

Below is the complete request flow and data processing pipeline of OmniBrief:

```mermaid
flowchart TD
    subgraph Client ["Client Layer"]
        User["User / Web Browser"]
        UI["Next.js Glassmorphism UI (Dashboard & Auth)"]
    end

    subgraph Server ["Next.js Server & API Routes"]
        MW["Middleware (Auth Cookie Validation)"]
        RL["Rate Limiter (lib/rate-limit.ts)"]
        ENV["Zod Env Validator (lib/env.ts)"]
        
        subgraph Endpoints ["API Routes"]
            AuthAPI["/api/auth (Login/Register)"]
            UploadAPI["/api/upload"]
            URLAPI["/api/process-url"]
            HistAPI["/api/history"]
        end
    end

    subgraph Pipeline ["Processing Engine"]
        YTDLP["yt-dlp (YouTube Extraction)"]
        FFMPEG["ffmpeg (Audio Compression/Normalization)"]
        PARSERS["pdf-parse / mammoth (Doc Extraction)"]
    end

    subgraph AI ["Dual AI Orchestration Engine"]
        GROQ["Groq API (Llama 3.3 & Whisper-v3)"]
        GEMINI["Google Gemini 3.6 Flash (Multimodal & Vision AI)"]
    end

    subgraph Storage ["Persistence Layer"]
        DB["PostgreSQL (Neon Serverless Postgres)"]
    end

    User --> UI
    UI --> MW
    MW --> RL
    RL --> ENV
    ENV --> Endpoints
    UploadAPI --> Pipeline
    URLAPI --> Pipeline
    Pipeline --> AI
    AI --> Storage
    Storage --> UI
```

---

## 🛠️ Architecture & Tech Stack

OmniBrief is built with a modern, scalable stack:

- **Frontend**: Next.js 15, React 19, CSS Modules (Custom Glassmorphism Design System)
- **Backend**: Next.js API Routes (Serverless-ready architecture)
- **Security & Reliability**:
  - **Rate Limiting**: Sliding window protection (`lib/rate-limit.ts`) returning standard `429 Too Many Requests`
  - **Env Validation**: Strict Zod schema checking (`lib/env.ts`) on startup
- **Processing**:
  - `ffmpeg` / `fluent-ffmpeg`: Media compression & normalization
  - `yt-dlp`: Direct high-speed YouTube audio extraction
  - `officeparser` & `html-to-text`: Document text extraction
- **AI Layers**:
  - **Orchestration**: Custom fallback logic ensuring 99.9% reliability
  - **Models**: Llama / GPT-OSS (Text), Whisper `large-v3-turbo` (Audio up to 24MB compressed), Google Gemini 3.6 Flash (Multimodal & Vision AI)
- **Testing**: Vitest test suite (`__tests__/`) for unit coverage

---

## 🔒 Limitations

To ensure smooth performance during the demo/beta:
- **Max Upload Size**: 4MB hard direct upload limit (aligned with Vercel Hobby request limits); URL media downloads support up to 25MB raw and 24MB compressed audio for Whisper `large-v3-turbo`.
- **Processing Budget**: Documents run within a 50s app budget and media runs within a 240s app budget (Vercel Hobby functions support up to 300s).
- **YouTube**: Supports public, non-age-restricted videos only.

---

<p align="center">
  Made with ❤️ using Next.js & AI
</p>