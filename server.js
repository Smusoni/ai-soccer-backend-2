// server.js — BallKnowledge Part 1 (training-clip, real-time analysis only)
import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Resend } from 'resend';
import Stripe from 'stripe';
import { GoogleAIFileManager } from '@google/generative-ai/server';
import os from 'os';
import https from 'https';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

/* ---------- ENV + constants ---------- */
const JWT_SECRET  = process.env.JWT_SECRET || 'dev_secret_change_me';
const GEMINI_KEY  = process.env.GEMINI_API_KEY || '';
const RESEND_KEY  = process.env.RESEND_API_KEY || '';
const resend      = RESEND_KEY ? new Resend(RESEND_KEY) : null;
const STRIPE_SECRET    = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_PUB_KEY   = process.env.STRIPE_PUBLISHABLE_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_LOOKUP_KEY = process.env.STRIPE_PRICE_LOOKUP_KEY || 'Training_Video_Analysis_-293c440';
const STRIPE_PRICE_ID = process.env.STRIPE_PRICE_ID || 'price_1T1qtKRxzNyC9x7cEhux3Agz';
const FREE_ANALYSIS_LIMIT = 2;
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const stripe = STRIPE_SECRET ? new Stripe(STRIPE_SECRET) : null;
const APP_ORIGINS = (process.env.APP_ORIGINS ||
  'https://smusoni.github.io,http://localhost:8080')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const PORT = process.env.PORT || 3001;

/* ---------- Express setup ---------- */
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const app = express();

app.use(cors({ origin: APP_ORIGINS }));

// Stripe webhook needs raw body - must be before express.json()
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe) return res.status(400).send('Stripe not configured');
  
  let event;
  try {
    if (STRIPE_WEBHOOK_SECRET) {
      const sig = req.headers['stripe-signature'];
      event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
    } else {
      event = JSON.parse(req.body.toString());
    }
  } catch (err) {
    console.error('[BK] Stripe webhook signature failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`[BK] Stripe event: ${event.type}`);

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const userId = session.metadata?.userId;
    const customerId = session.customer;
    if (userId) {
      try {
        await pool.query(
          'UPDATE users SET subscription_status = $1, stripe_customer_id = $2 WHERE id = $3',
          ['active', customerId, userId]
        );
        console.log(`[BK] User ${userId} subscription activated`);
      } catch (e) { console.error('[BK] Webhook DB error:', e.message); }
    }
  }

  if (event.type === 'customer.subscription.deleted') {
    const sub = event.data.object;
    const customerId = sub.customer;
    try {
      await pool.query(
        'UPDATE users SET subscription_status = $1 WHERE stripe_customer_id = $2',
        ['cancelled', customerId]
      );
      console.log(`[BK] Subscription cancelled for stripe customer ${customerId}`);
    } catch (e) { console.error('[BK] Webhook DB error:', e.message); }
  }

  res.json({ received: true });
});

app.use(express.json({ limit: "2mb" }));
app.use(express.static('.'));

/* ---------- PostgreSQL DB ---------- */
const pool = new pg.Pool({
  connectionString: process.env.POSTGRES_URL || process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' || process.env.POSTGRES_URL?.includes('railway')
    ? { rejectUnauthorized: false }
    : false,
});

async function initDB() {
  if (!process.env.POSTGRES_URL && !process.env.DATABASE_URL) {
    console.error('[BK] WARNING: No POSTGRES_URL or DATABASE_URL env var found. Database will not work.');
    return;
  }
  const client = await pool.connect();
  try {
    const tables = [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT,
        email TEXT UNIQUE NOT NULL,
        pass_hash TEXT,
        age INTEGER,
        dob TEXT,
        subscription_status TEXT DEFAULT 'free',
        stripe_customer_id TEXT,
        created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
      )`,
      `CREATE TABLE IF NOT EXISTS profiles (
        user_id TEXT PRIMARY KEY,
        name TEXT,
        age INTEGER,
        dob TEXT,
        height INTEGER,
        weight TEXT,
        foot TEXT,
        position TEXT,
        skill TEXT,
        updated_at BIGINT
      )`,
      `CREATE TABLE IF NOT EXISTS clips (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        url TEXT,
        public_id TEXT,
        created_at TEXT,
        bytes INTEGER,
        duration REAL,
        width INTEGER,
        height INTEGER,
        format TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS analyses (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        candidate_name TEXT,
        video_type TEXT DEFAULT 'training',
        skill_focus TEXT,
        secondary_skills JSONB DEFAULT '[]',
        session_summary TEXT,
        current_level TEXT,
        technical_analysis JSONB DEFAULT '{}',
        improvement_tips JSONB DEFAULT '[]',
        common_mistakes JSONB DEFAULT '[]',
        practice_progression JSONB DEFAULT '[]',
        youtube_recommendations JSONB DEFAULT '[]',
        video_url TEXT,
        public_id TEXT,
        skill TEXT,
        assessment_submission BOOLEAN NOT NULL DEFAULT FALSE,
        analysis_status TEXT NOT NULL DEFAULT 'complete',
        analysis_error TEXT,
        raw JSONB DEFAULT '{}',
        created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
      )`,
      `CREATE TABLE IF NOT EXISTS assessment_grades (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        source_key TEXT NOT NULL,
        source_analysis_ids JSONB NOT NULL,
        standard_version TEXT NOT NULL DEFAULT 'v0',
        test_results JSONB NOT NULL DEFAULT '{}',
        overall_score NUMERIC,
        overall_level INTEGER,
        score_spread JSONB NOT NULL DEFAULT '{}',
        grade_entitled BOOLEAN NOT NULL DEFAULT TRUE,
        plan_entitled BOOLEAN NOT NULL DEFAULT TRUE,
        playing_style TEXT,
        grade_status TEXT NOT NULL DEFAULT 'grading',
        grade_error TEXT,
        failure_detail JSONB,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        UNIQUE (user_id, source_key)
      )`,
      `CREATE TABLE IF NOT EXISTS drill_catalog (
        id TEXT PRIMARY KEY,
        test TEXT NOT NULL,
        weakness TEXT NOT NULL,
        level_min INTEGER NOT NULL,
        level_max INTEGER NOT NULL,
        drill_name TEXT NOT NULL,
        setup TEXT NOT NULL,
        pattern TEXT NOT NULL,
        form_points JSONB NOT NULL DEFAULT '[]',
        acceptable_substitutions JSONB NOT NULL DEFAULT '[]',
        video_url TEXT,
        UNIQUE (test, weakness, level_min, level_max)
      )`,
      `CREATE TABLE IF NOT EXISTS assessment_plans (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        grade_id TEXT NOT NULL UNIQUE,
        plan_data JSONB NOT NULL,
        plan_status TEXT NOT NULL DEFAULT 'complete',
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS player_stats (
        user_id TEXT PRIMARY KEY,
        total_analyses INTEGER DEFAULT 0,
        skill_frequency JSONB DEFAULT '{}',
        skill_levels JSONB DEFAULT '{}',
        skill_last_seen JSONB DEFAULT '{}',
        monthly_activity JSONB DEFAULT '{}',
        last_analysis_at BIGINT,
        updated_at BIGINT
      )`,
      `CREATE TABLE IF NOT EXISTS skill_reminders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        skill TEXT NOT NULL,
        drill TEXT,
        note TEXT,
        remind_at BIGINT NOT NULL,
        completed BOOLEAN DEFAULT FALSE,
        created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
        updated_at BIGINT
      )`,
      `CREATE TABLE IF NOT EXISTS experience_feedback (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        rating TEXT NOT NULL,
        flow_step TEXT,
        comment TEXT,
        metadata JSONB DEFAULT '{}',
        created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
      )`,
    ];

    for (const sql of tables) {
      try { await client.query(sql); }
      catch (e) { console.error(`[BK] Table creation note: ${e.message}`); }
    }

    const addCol = async (table, col, type) => {
      try { await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${type}`); }
      catch (e) { /* column may already exist */ }
    };
    await addCol('users', 'name', 'TEXT');
    await addCol('users', 'pass_hash', 'TEXT');
    await addCol('users', 'password_hash', 'TEXT');
    await addCol('users', 'age', 'INTEGER');
    await addCol('users', 'dob', 'TEXT');
    await addCol('users', 'subscription_status', "TEXT DEFAULT 'free'");
    await addCol('users', 'stripe_customer_id', 'TEXT');
    await addCol('analyses', 'candidate_name', 'TEXT');
    await addCol('analyses', 'video_type', "TEXT DEFAULT 'training'");
    await addCol('analyses', 'skill_focus', 'TEXT');
    await addCol('analyses', 'secondary_skills', "JSONB DEFAULT '[]'");
    await addCol('analyses', 'session_summary', 'TEXT');
    await addCol('analyses', 'current_level', 'TEXT');
    await addCol('analyses', 'technical_analysis', "JSONB DEFAULT '{}'");
    await addCol('analyses', 'improvement_tips', "JSONB DEFAULT '[]'");
    await addCol('analyses', 'common_mistakes', "JSONB DEFAULT '[]'");
    await addCol('analyses', 'practice_progression', "JSONB DEFAULT '[]'");
    await addCol('analyses', 'youtube_recommendations', "JSONB DEFAULT '[]'");
    await addCol('analyses', 'video_url', 'TEXT');
    await addCol('analyses', 'public_id', 'TEXT');
    await addCol('analyses', 'skill', 'TEXT');
    await addCol('analyses', 'assessment_submission', 'BOOLEAN NOT NULL DEFAULT FALSE');
    await addCol('analyses', 'analysis_status', "TEXT NOT NULL DEFAULT 'complete'");
    await addCol('analyses', 'analysis_error', 'TEXT');
    await addCol('analyses', 'raw', "JSONB DEFAULT '{}'");
    await addCol('player_stats', 'monthly_activity', "JSONB DEFAULT '{}'");
    await addCol('skill_reminders', 'drill', 'TEXT');
    await addCol('skill_reminders', 'note', 'TEXT');
    await addCol('skill_reminders', 'completed', "BOOLEAN DEFAULT FALSE");
    await addCol('skill_reminders', 'updated_at', 'BIGINT');
    await addCol('experience_feedback', 'flow_step', 'TEXT');
    await addCol('experience_feedback', 'comment', 'TEXT');
    await addCol('experience_feedback', 'metadata', "JSONB DEFAULT '{}'");
    await addCol('experience_feedback', 'created_at', 'BIGINT');
    await addCol('assessment_grades', 'playing_style', 'TEXT');
    await addCol('assessment_grades', 'failure_detail', 'JSONB');
    try { await client.query(`ALTER TABLE assessment_grades ALTER COLUMN plan_entitled SET DEFAULT TRUE`); } catch {}

    // Drop NOT NULL constraints on legacy columns that our code doesn't populate
    const dropNotNull = async (table, col) => {
      try { await client.query(`ALTER TABLE ${table} ALTER COLUMN ${col} DROP NOT NULL`); }
      catch (e) { /* column may not exist or already nullable */ }
    };
    await dropNotNull('analyses', 'analysis_data');
    await dropNotNull('analyses', 'video_url');
    await dropNotNull('analyses', 'user_id');
    await dropNotNull('users', 'name');
    await dropNotNull('users', 'pass_hash');
    await dropNotNull('users', 'password_hash');

    // Set defaults on legacy columns so inserts don't fail
    try { await client.query(`ALTER TABLE analyses ALTER COLUMN analysis_data SET DEFAULT '{}'::jsonb`); } catch {}
    try { await client.query(`ALTER TABLE users ALTER COLUMN password_hash SET DEFAULT ''`); } catch {}
    try { await client.query(`ALTER TABLE analyses ALTER COLUMN video_type DROP NOT NULL`); } catch {}
    try { await client.query(`ALTER TABLE analyses ALTER COLUMN video_type SET DEFAULT 'training'`); } catch {}

    // Migrate password_hash -> pass_hash if old schema exists
    try {
      const colCheck = await client.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'password_hash'
      `);
      if (colCheck.rows.length > 0) {
        await client.query(`UPDATE users SET pass_hash = password_hash WHERE pass_hash IS NULL AND password_hash IS NOT NULL`);
        console.log('[BK] Migrated password_hash -> pass_hash');
      }
    } catch (e) { console.error('[BK] password_hash migration skipped:', e.message); }
    await seedPlanDrillCatalog();
    console.log('[BK] PostgreSQL tables initialized');
  } catch (e) {
    console.error('[BK] Failed to initialize DB tables:', e.message);
  } finally {
    client.release();
  }
}

/* ---------- DB helper functions ---------- */
async function findUser(email) {
  const { rows } = await pool.query(
    'SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [String(email)]
  );
  return rows[0] || null;
}

async function findUserById(id) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] || null;
}

async function createUser({ id, name, email, passHash, age, dob }) {
  await pool.query(
    `INSERT INTO users (id, name, email, pass_hash, password_hash, age, dob)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, name, email, passHash, passHash, age, dob]
  );
}

async function updateUser(id, fields) {
  const sets = [];
  const vals = [];
  let i = 1;
  for (const [key, val] of Object.entries(fields)) {
    const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
    sets.push(`${col} = $${i++}`);
    vals.push(val);
  }
  if (sets.length === 0) return;
  vals.push(id);
  await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${i}`, vals);
}

async function getProfile(userId) {
  const { rows } = await pool.query('SELECT * FROM profiles WHERE user_id = $1', [userId]);
  if (!rows[0]) return {};
  const r = rows[0];
  return { name: r.name, age: r.age, dob: r.dob, height: r.height, weight: r.weight, foot: r.foot, position: r.position, skill: r.skill, updatedAt: r.updated_at };
}

async function upsertProfile(userId, body) {
  const existing = await getProfile(userId);
  let heightInches = existing.height ?? null;

  if (body.heightFeet != null || body.heightInches != null) {
    const ft   = Number(body.heightFeet || 0);
    const inch = Number(body.heightInches || 0);
    const total = ft * 12 + inch;
    if (total > 0) heightInches = total;
  } else if (body.height != null) {
    const h = Number(body.height);
    if (!Number.isNaN(h) && h > 0) heightInches = h;
  }

  const profile = {
    name: body.name ?? existing.name ?? null,
    age: body.age ?? existing.age ?? null,
    dob: body.dob ?? existing.dob ?? null,
    height: heightInches,
    weight: body.weight ?? existing.weight ?? null,
    foot: body.foot ?? existing.foot ?? null,
    position: body.position ?? existing.position ?? null,
    skill: body.skill ?? existing.skill ?? null,
    updated_at: Date.now(),
  };

  await pool.query(
    `INSERT INTO profiles (user_id, name, age, dob, height, weight, foot, position, skill, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id) DO UPDATE SET
       name = $2, age = $3, dob = $4, height = $5, weight = $6,
       foot = $7, position = $8, skill = $9, updated_at = $10`,
    [userId, profile.name, profile.age, profile.dob, profile.height, profile.weight, profile.foot, profile.position, profile.skill, profile.updated_at]
  );
  return profile;
}

async function getAnalysesByUser(userId) {
  const { rows } = await pool.query(
    'SELECT * FROM analyses WHERE user_id = $1 ORDER BY created_at DESC', [userId]
  );
  return rows.map(r => ({
    id: r.id, candidateName: r.candidate_name, videoType: r.video_type,
    skillFocus: r.skill_focus, secondarySkills: r.secondary_skills,
    sessionSummary: r.session_summary, currentLevel: r.current_level,
    technicalAnalysis: r.technical_analysis, improvementTips: r.improvement_tips,
    commonMistakesForPosition: r.common_mistakes, practiceProgression: r.practice_progression,
    youtubeRecommendations: r.youtube_recommendations,
    video_url: r.video_url, public_id: r.public_id, skill: r.skill,
    assessmentSubmission: r.assessment_submission,
    analysis_status: r.analysis_status || 'complete',
    raw: r.raw, created_at: r.created_at instanceof Date ? r.created_at.getTime() : Number(r.created_at) || Date.now(),
  }));
}

async function getAnalysisById(userId, analysisId) {
  const { rows } = await pool.query(
    'SELECT * FROM analyses WHERE id = $1 AND user_id = $2', [analysisId, userId]
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    id: r.id, candidateName: r.candidate_name, videoType: r.video_type,
    skillFocus: r.skill_focus, secondarySkills: r.secondary_skills,
    sessionSummary: r.session_summary, currentLevel: r.current_level,
    technicalAnalysis: r.technical_analysis, improvementTips: r.improvement_tips,
    commonMistakesForPosition: r.common_mistakes, practiceProgression: r.practice_progression,
    youtubeRecommendations: r.youtube_recommendations,
    video_url: r.video_url, public_id: r.public_id, skill: r.skill,
    assessmentSubmission: r.assessment_submission,
    analysis_status: r.analysis_status || 'complete',
    raw: r.raw, created_at: r.created_at instanceof Date ? r.created_at.getTime() : Number(r.created_at) || Date.now(),
  };
}

async function insertAnalysis(userId, item) {
  const doInsert = () => pool.query(
    `INSERT INTO analyses (id, user_id, candidate_name, video_type, skill_focus, secondary_skills,
       session_summary, current_level, technical_analysis, improvement_tips, common_mistakes,
       practice_progression, youtube_recommendations, video_url, public_id, skill, assessment_submission,
       analysis_status, analysis_error, raw)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
    [item.id, userId, item.candidateName, item.videoType || 'training', item.skillFocus,
     JSON.stringify(item.secondarySkills || []), item.sessionSummary, item.currentLevel,
     JSON.stringify(item.technicalAnalysis || {}), JSON.stringify(item.improvementTips || []),
     JSON.stringify(item.commonMistakesForPosition || []), JSON.stringify(item.practiceProgression || []),
     JSON.stringify(item.youtubeRecommendations || []), item.video_url || null, item.public_id || null,
     item.skill || null, item.assessmentSubmission === true, item.analysisStatus || 'complete',
     item.analysisError || null, JSON.stringify(item.raw || {})]
  );

  try {
    await doInsert();
    if (item.analysisStatus !== 'pending') {
      updatePlayerStats(userId, item).catch(e =>
        console.error('[BK] updatePlayerStats failed:', e.message)
      );
    }
  } catch (e) {
    console.error('[BK] insertAnalysis first attempt failed:', e.message);
    if (e.message.includes('does not exist') || e.message.includes('undefined column') || e.message.includes('not-null constraint') || e.message.includes('violates not')) {
      console.log('[BK] Attempting to create/fix analyses table and retry...');
      try {
        await pool.query(`CREATE TABLE IF NOT EXISTS analyses (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, candidate_name TEXT,
          video_type TEXT DEFAULT 'training', skill_focus TEXT,
          secondary_skills JSONB DEFAULT '[]', session_summary TEXT, current_level TEXT,
          technical_analysis JSONB DEFAULT '{}', improvement_tips JSONB DEFAULT '[]',
          common_mistakes JSONB DEFAULT '[]', practice_progression JSONB DEFAULT '[]',
          youtube_recommendations JSONB DEFAULT '[]', video_url TEXT, public_id TEXT,
          skill TEXT, assessment_submission BOOLEAN NOT NULL DEFAULT FALSE,
          analysis_status TEXT NOT NULL DEFAULT 'complete', analysis_error TEXT, raw JSONB DEFAULT '{}',
          created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
        )`);
        const addCol = async (col, type) => {
          try { await pool.query(`ALTER TABLE analyses ADD COLUMN IF NOT EXISTS ${col} ${type}`); } catch {}
        };
        await addCol('candidate_name', 'TEXT'); await addCol('video_type', "TEXT DEFAULT 'training'");
        await addCol('skill_focus', 'TEXT'); await addCol('secondary_skills', "JSONB DEFAULT '[]'");
        await addCol('session_summary', 'TEXT'); await addCol('current_level', 'TEXT');
        await addCol('technical_analysis', "JSONB DEFAULT '{}'"); await addCol('improvement_tips', "JSONB DEFAULT '[]'");
        await addCol('common_mistakes', "JSONB DEFAULT '[]'"); await addCol('practice_progression', "JSONB DEFAULT '[]'");
        await addCol('youtube_recommendations', "JSONB DEFAULT '[]'"); await addCol('video_url', 'TEXT');
        await addCol('public_id', 'TEXT'); await addCol('skill', 'TEXT');
        await addCol('assessment_submission', 'BOOLEAN NOT NULL DEFAULT FALSE');
        await addCol('analysis_status', "TEXT NOT NULL DEFAULT 'complete'");
        await addCol('analysis_error', 'TEXT');
        await addCol('raw', "JSONB DEFAULT '{}'");
        // Fix legacy NOT NULL constraints
        try { await pool.query(`ALTER TABLE analyses ALTER COLUMN analysis_data DROP NOT NULL`); } catch {}
        try { await pool.query(`ALTER TABLE analyses ALTER COLUMN analysis_data SET DEFAULT '{}'::jsonb`); } catch {}
        await doInsert();
        if (item.analysisStatus !== 'pending') {
          updatePlayerStats(userId, item).catch(e =>
            console.error('[BK] updatePlayerStats failed:', e.message)
          );
        }
        console.log('[BK] Retry succeeded after table fix');
      } catch (retryErr) {
        console.error('[BK] insertAnalysis retry also failed:', retryErr.message);
        throw retryErr;
      }
    } else {
      throw e;
    }
  }
}

async function buildTrainingAnalysisItem({ id, createdAt, currentUser, profile, videoUrl, videoData, publicId, requestedFocus, assessmentSubmission }) {
  const result = await runTextAnalysisForTraining({
    profile,
    user: currentUser || {},
    videoUrl,
    videoData,
    skill: requestedFocus || profile.skill || null,
  });

  const candidateName = profile.name?.trim() || currentUser?.name?.trim() || 'Player';
  return {
    id: id || uuidv4(),
    candidateName,
    videoType: 'training',
    skillFocus: result.skillFocus,
    secondarySkills: result.secondarySkills,
    sessionSummary: result.sessionSummary,
    currentLevel: result.currentLevel,
    sessionSnapshot: result.sessionSnapshot,
    technicalAnalysis: result.technicalAnalysis,
    improvementTips: result.improvementTips,
    commonMistakesForPosition: result.commonMistakesForPosition,
    practiceProgression: result.practiceProgression,
    trendVsLastSessions: result.trendVsLastSessions,
    nextSessionPlan: result.nextSessionPlan,
    youtubeRecommendations: result.youtubeRecommendations,
    video_url: videoUrl,
    public_id: publicId || null,
    skill: requestedFocus || profile.skill || null,
    assessmentSubmission: assessmentSubmission === true,
    analysisStatus: 'complete',
    analysisError: null,
    raw: result.raw,
    created_at: createdAt ?? Date.now(),
  };
}

async function updateCompletedAnalysis(userId, item) {
  const { rowCount } = await pool.query(
    `UPDATE analyses SET candidate_name = $3, video_type = $4, skill_focus = $5, secondary_skills = $6::jsonb,
       session_summary = $7, current_level = $8, technical_analysis = $9::jsonb, improvement_tips = $10::jsonb,
       common_mistakes = $11::jsonb, practice_progression = $12::jsonb, youtube_recommendations = $13::jsonb,
       video_url = $14, public_id = $15, skill = $16, assessment_submission = TRUE,
       analysis_status = 'complete', analysis_error = NULL, raw = $17::jsonb
     WHERE id = $1 AND user_id = $2 AND analysis_status = 'pending'`,
    [item.id, userId, item.candidateName, item.videoType, item.skillFocus,
     JSON.stringify(item.secondarySkills || []), item.sessionSummary, item.currentLevel,
     JSON.stringify(item.technicalAnalysis || {}), JSON.stringify(item.improvementTips || []),
     JSON.stringify(item.commonMistakesForPosition || []), JSON.stringify(item.practiceProgression || []),
     JSON.stringify(item.youtubeRecommendations || []), item.video_url || null, item.public_id || null,
     item.skill || null, JSON.stringify(item.raw || {})]
  );
  if (!rowCount) throw new Error('Pending assessment row no longer exists.');
}

async function completeAssessmentAnalysis(userId, input) {
  try {
    const item = await buildTrainingAnalysisItem(input);
    await updateCompletedAnalysis(userId, item);
    await updatePlayerStats(userId, item);
    try {
      await maybeStartAssessmentGrade(userId);
    } catch (gradeError) {
      console.error(`[BK] Could not start Assessment grade for user ${userId}:`, gradeError);
    }
  } catch (error) {
    try {
      await pool.query(
        `UPDATE analyses SET analysis_status = 'failed', analysis_error = $1
         WHERE id = $2 AND user_id = $3 AND analysis_status = 'pending'`,
        ['Analysis failed. Please re-film and try again.', input.id, userId]
      );
    } catch (statusError) {
      console.error(`[BK] Could not mark assessment analysis ${input.id} failed:`, statusError.message);
    }
    console.error(`[BK] Assessment analysis ${input.id} failed:`, error);
  }
}

const ASSESSMENT_SKILLS = [
  { n: 1, name: 'Juggling', skill: 'Juggling' },
  { n: 2, name: 'Dribbling', skill: 'Dribbling' },
  { n: 3, name: 'Shooting', skill: 'Shooting' },
  { n: 4, name: 'First Touch', skill: 'First Touch' },
  { n: 5, name: 'Passing', skill: 'Passing' },
];

const PLAN_DRILL_CATALOG = [
  { id:'jug-general', test:'Juggling', weakness:'general', min:1, max:6, name:'Juggling control lane', setup:'One size-appropriate ball on a flat surface; keep the whole body in frame.', pattern:'Work the next step in the juggling chain: start from the feet, add the weak foot, alternate, then vary surfaces and heights as the level requires.', points:['Keep the ball close and below the target height for the current step.','Stay balanced and keep the rhythm unbroken.'], substitutions:[] },
  { id:'jug-weak-foot', test:'Juggling', weakness:'weak_foot', min:1, max:3, name:'Weak-foot juggle progression', setup:'One ball on a flat surface; start with the ball at the feet.', pattern:'Build weak-foot-only touches, then walk and juggle with that foot before returning to a stationary streak.', points:['Use the weak foot for every touch in the one-foot block.','Keep the ball below the knees and remain in one spot when working the stationary streak.'], substitutions:[] },
  { id:'jug-variation', test:'Juggling', weakness:'variation', min:3, max:6, name:'Surface-and-height pattern', setup:'One ball and a clear, flat space.', pattern:'Alternate feet and cycle inside, outside, and top-of-foot contacts while changing low, mid, and high touches on purpose.', points:['Make the surface change visible.','Keep the ball in a small space and recover the same rhythm after each variation.'], substitutions:[] },
  { id:'drib-general', test:'Dribbling', weakness:'general', min:1, max:6, name:'Close-control progression run', setup:'A ball and cones or an open space with visible turning points.', pattern:'Carry the ball through the next step of the dribbling chain: close walking touches, turns, pace changes, chained moves, then full-speed control.', points:['Keep the ball within one step.','Use both feet as the current step requires and lift the head between touches.'], substitutions:['Use open space instead of cones.'] },
  { id:'drib-weak-foot', test:'Dribbling', weakness:'weak_foot', min:1, max:4, name:'Weak-foot carry lane', setup:'A ball and cones or an open space.', pattern:'Carry half the run with the weak foot, then use both feet through a turn and change of pace.', points:['Weak-foot touches must steer the ball, not only push it.','Keep the ball within one step.'], substitutions:['Use open space instead of cones.'] },
  { id:'drib-tight-space', test:'Dribbling', weakness:'close_control', min:2, max:5, name:'Tight-space turn chain', setup:'Cones with small gaps, or visible turning points in open space.', pattern:'Move through tight gaps, execute a turn, then chain a second move and accelerate without letting the ball spill away.', points:['Slow-slow-fast pace change.','Keep the head up between touches.'], substitutions:['Use open space and mark turning points with shoes or other safe objects.'] },
  { id:'shoot-general', test:'Shooting', weakness:'general', min:1, max:6, name:'Normal power-shot progression', setup:'A ball and any goal size or a marked target.', pattern:'Repeat the normal power shot from a set or rolling ball; build the next step in plant, laces contact, power, placement, and repeatability.', points:['Plant beside the ball and point toward the target.','Lock the ankle and strike with the laces.'], substitutions:['Any goal size or a marked target.'] },
  { id:'shoot-plant', test:'Shooting', weakness:'plant_foot', min:1, max:4, name:'Plant-and-laces sequence', setup:'A ball, target, and a consistent starting spot.', pattern:'Set the ball, place the plant foot beside it pointing at the target, strike with the laces, and follow through toward the target.', points:['Keep the plant foot close and stable.','Keep the knee over the ball and finish toward the target.'], substitutions:['Any goal size or a marked target.'] },
  { id:'shoot-placement', test:'Shooting', weakness:'placement', min:2, max:6, name:'Power-shot placement lane', setup:'A ball and any goal size or a marked target with visible target zones.', pattern:'Use the normal power shot to choose a target zone; add rolling service, movement, and the weak foot as the current step allows.', points:['Keep power-shot mechanics consistent while changing the chosen target.','Curl, bend, and trick shots are outside this assessment lane.'], substitutions:['Any goal size or a marked target.'] },
  { id:'touch-general', test:'First Touch', weakness:'general', min:1, max:6, name:'Receiving progression', setup:'A ball and a wall, partner, rebounder, or a safe drop-from-hands setup.', pattern:'Repeat a predictable serve, cushion the ball, and progress from control in front to a purposeful touch into space.', points:['Prepare the body before the ball arrives.','Keep the first touch close or direct it into the chosen space.'], substitutions:['Use a wall, a partner, a rebounder, or a drop from hands.'] },
  { id:'touch-ground', test:'First Touch', weakness:'ground', min:1, max:6, name:'Ground-ball cushion', setup:'A ball and a wall, partner, or rebounder serving ground balls.', pattern:'Receive ground service and cushion it close; progress toward a one-touch touch into stride.', points:['Soften the receiving surface.','Keep the ball close enough for the next action.'], substitutions:['Use a wall, partner, or rebounder.'] },
  { id:'touch-air', test:'First Touch', weakness:'air', min:1, max:6, name:'Air-ball drop and control', setup:'A ball and safe open space; drop from hands or use a wall, partner, or rebounder.', pattern:'Bring the ball down before the second bounce, then progress to a cushion with a settling touch and controlled height serve.', points:['Track the ball and choose the receiving surface early.','Avoid a chase step after contact.'], substitutions:['Drop from hands, use a wall rebound, partner serve, or rebounder.'] },
  { id:'touch-thigh-chest', test:'First Touch', weakness:'thigh_chest', min:1, max:6, name:'Thigh-and-chest cushion', setup:'A ball and safe open space; self-drop or partner serve.', pattern:'Receive a manageable bouncing or aerial serve with thigh or chest, cushion it down, then move into the next touch.', points:['Relax the contact surface to absorb the ball.','Keep the ball in front and close after the cushion.'], substitutions:['Use a self-drop or partner serve.'] },
  { id:'touch-directional', test:'First Touch', weakness:'directional', min:1, max:6, name:'Directional first touch', setup:'A ball and a wall, partner, or rebounder; mark an open-space lane.', pattern:'Receive service and take the first touch across the body or into the marked space, then move into that space.', points:['Choose the direction before contact.','Let the first stride follow the touch.'], substitutions:['Use a wall, partner, or rebounder; mark space with a cone or shoe.'] },
  { id:'pass-general', test:'Passing', weakness:'general', min:1, max:6, name:'Passing accuracy progression', setup:'A ball and a target: wall, cone, shoe, or taped square.', pattern:'Use one touch to set, then pass from standing; progress distance, weight, weak-foot quality, and one-touch wall rhythm inside the passing lane.', points:['Lock the ankle and choose the pass weight.','Set the ball before the pass unless working the one-touch step.'], substitutions:['Use a wall, cone, shoe, or taped square as the target.'] },
  { id:'pass-weak-foot', test:'Passing', weakness:'weak_foot', min:1, max:3, name:'Weak-foot target passes', setup:'A ball and a wall, cone, shoe, or taped-square target.', pattern:'Complete the assessment pattern of three right-foot and three left-foot passes; give the weak foot its own deliberate repetitions.', points:['Plant beside the ball and aim the hips toward the target.','Choose a weight that reaches the target without running through it.'], substitutions:['Use a wall, cone, shoe, or taped square as the target.'] },
  { id:'pass-accuracy', test:'Passing', weakness:'accuracy', min:1, max:5, name:'Target-and-distance passing', setup:'A ball, target, and a measured passing distance.', pattern:'Hit the target at the next distance in the passing chain, then repeat with both feet.', points:['Point the plant foot toward the target.','Keep the strike surface and follow-through consistent.'], substitutions:['Use a wall, cone, shoe, or taped square as the target.'] },
  { id:'pass-weight', test:'Passing', weakness:'weight', min:2, max:6, name:'Pass-weight control', setup:'A ball and a wall or target that shows whether the pass is firm or soft.', pattern:'Alternate firm and soft passes on purpose, then progress into one-touch wall flow at tempo.', points:['Choose the weight before contact.','Keep the ankle firm and observe how the ball reaches or returns from the target.'], substitutions:['Use a wall, cone, shoe, or taped square as the target.'] },
];

const STANDARD_V0 = {
  Juggling: `L1: streak under about 10; drops/chasing, uncontrolled high ball. L2: long streak possible but one foot only or height uncontrolled/chasing. L3: both feet appear, alternate in stretches; mostly below waist; toe-heavy caps L3. L4: long alternating rhythm and still base, but one surface at one height. L5: on demand inside/outside/top, low/high, both feet, small space. L6: L5 plus creative patterns/tricks landed without broken rhythm.`,
  Dribbling: `L1: big touches escape a stride, head down, one foot, walking. L2: close at slow speed, simple strong-foot turns, weak foot only pushes. L3: both feet at jogging pace, basic moves at moderate pace, head up between touches. L4: tight at speed, chained moves, reliable weak foot, intentional pace changes. L5: game speed, deceptive both ways, plays out of pressure, head up. L6: full speed, any surface, creative combinations and separation; control never limits choice.`,
  Shooting: `L1: toe pokes, wrong plant, falls off, inconsistent power. L2: laces and beside-ball plant appear inconsistently; low/moderate power. L3: locked ankle/laces most reps, consistent plant, moderate power, scattered placement. L4: repeatable pace mechanics, strong power, intentional corners, quick setup. L5: full power off movement, corner placement, short backlift, credible weak foot. L6: pro power and placement, first time, both feet, identical mechanics at full speed.`,
  'First Touch': `Score each shown subtype separately: ground, air, thighChest, directional. L1: ball gets chased; air swatted/missed. L2: ground stops in front usually with second touch; air survives with extra touches. L3: one-touch ground cushion close; air controlled with settling touch; direction accidental. L4: ground touch moves into space on purpose; air settled without bounce on most reps. L5: directs away from pressure with either foot/all surfaces; serve speed does not change quality. L6: any serve killed or redirected in one touch and starts the attack. For subtype scoring, use only directly observable facts and leave unseen subtypes unscored.`,
  Passing: `L1: misses/dribbles to target, toe/shank, wrong plant/hips, weak foot barely attempted. L2: strong foot reaches short target; weak foot inaccurate; changing mechanics. L3: both feet hit most reps, plant/hips mostly right, inconsistent weight. L4: crisp consistent weight, correct inside-foot angle/firm ankle, both feet, rhythm. L5: one-touch tempo with both feet, drives or softens on demand, weak foot near-identical. L6: pro precision, any test distance/weight, disguise, weak foot indistinguishable, rare small misses.`,
};

function assessmentTestNumber(value) {
  const normalized = String(value || '').toLowerCase().trim().replace(/\s+/g, ' ');
  const stems = [
    { n: 1, re: /juggl/ }, { n: 2, re: /dribbl/ }, { n: 3, re: /shoot/ },
    { n: 4, re: /first touch|touch/ }, { n: 5, re: /pass/ },
  ];
  let earliest = null;
  for (const { n, re } of stems) {
    const match = re.exec(normalized);
    if (match && (!earliest || match.index < earliest.index)) earliest = { n, index: match.index };
  }
  return earliest?.n ?? null;
}

function assessmentSkillNumber(item) {
  return assessmentTestNumber(item?.skill) ?? assessmentTestNumber(item?.skillFocus);
}

function observerOneFootOnly(facts) {
  const right = facts?.rightTouches;
  const left = facts?.leftTouches;
  if (right !== null && right !== undefined && left !== null && left !== undefined) {
    const rightCount = Number(right);
    const leftCount = Number(left);
    if (Number.isFinite(rightCount) && Number.isFinite(leftCount) && ((rightCount > 0 && leftCount === 0) || (leftCount > 0 && rightCount === 0))) return true;
  }
  return facts?.oneFootOnly === true;
}

function observerNoJugglingVariation(facts) {
  const surfaceCount = facts?.surfaceCount ?? (Array.isArray(facts?.surfaces) && facts.surfaces.length ? facts.surfaces.length : null);
  const heightCount = facts?.heightCount ?? (Array.isArray(facts?.heights) && facts.heights.length ? facts.heights.length : null);
  return Number(surfaceCount) === 1 && Number(heightCount) === 1;
}

function parseGeminiJson(rawText, label) {
  try { return JSON.parse(rawText); } catch {}
  const match = String(rawText || '').match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`${label} returned no JSON object.`);
  try { return JSON.parse(match[0]); } catch { throw new Error(`${label} returned invalid JSON.`); }
}

function assessmentStageError(stage, error) {
  const wrapped = new Error(error?.message || String(error || 'Unknown grading error.'));
  wrapped.assessmentStage = stage;
  return wrapped;
}

async function generateAssessmentJson(videoUrl, prompt, label, callStage) {
  if (!genAI || !fileManager) throw assessmentStageError(callStage, new Error('Gemini API key is not configured.'));
  const contentParts = [];
  if (videoUrl) {
    let file;
    try { file = await uploadVideoToGemini(videoUrl, null); }
    catch (error) { throw assessmentStageError('video fetch', error); }
    contentParts.push({ fileData: { mimeType: file.mimeType, fileUri: file.uri } });
  }
  contentParts.push({ text: prompt });
  let result;
  try { ({ result } = await generateGeminiContent(contentParts, label)); }
  catch (error) { throw assessmentStageError(callStage, error); }
  try { return parseGeminiJson(result.response.text(), label); }
  catch (error) { throw assessmentStageError(callStage === 'observer call' ? 'observer validation' : callStage, error); }
}

function assessmentObserverPrompt(test, source) {
  return `You are Pass 1, a video OBSERVER for a soccer assessment. Return only strict JSON. Record directly visible facts and timestamps; no coaching, opinions, levels, scores, ranking, or conclusions. If the player/test/camera view is not sufficiently trackable, set usable=false and explain briefly. For shooting, no visible normal power-shot reps means unusable=true. For every factual event include a video timestamp in mm:ss. Never invent precision; use null or "not visible" when unknown.
TEST: ${test.name}. SOURCE REQUESTED SKILL: ${source.skill || test.skill}.
Extract counts where countable, right/left foot use and pattern, contact surfaces, ball heights, attempts and outcomes, drops/rescues, and timestamped key events. Populate capEvidence only when the video supports the fact.
Return this shape: {"usable":true,"unusableReason":null,"durationSeconds":null,"facts":{"totalTouches":null,"bestStreak":null,"rightTouches":null,"leftTouches":null,"oneFootOnly":false,"footPattern":[],"surfaces":[],"surfaceCount":null,"heights":[],"heightCount":null,"toeDominant":false,"toeStrikeMainContact":false,"plantFootConsistentlyWrong":false,"powerShotReps":null,"attempts":null,"successes":null,"firstTouchSubtypesShown":[],"subtypeFacts":{"ground":[],"air":[],"thighChest":[],"directional":[]}},"capEvidence":{"oneFootOnly":null,"noJugglingVariation":null,"toeDominant":null,"toeStrikeMainContact":null,"plantFootConsistentlyWrong":null},"events":[{"timestamp":"mm:ss","fact":"directly observable event"}]}. Use the relevant fields only; unknown counts must be null. Each true cap fact must have capEvidence set to the timestamp of an event that supports it. For first touch, subtype facts must identify actual seen actions. For every other skill, do not infer subtype observations.`;
}

function validateObserverFacts(observer, test) {
  if (observer?.usable === false) return false;
  if (!observer || observer.usable !== true || !observer.facts || !Array.isArray(observer.events)) {
    throw new Error(`${test.name} Observer output is missing required fact fields.`);
  }
  const timestampPattern = /^(?:\d{1,2}:)?\d{1,2}:\d{2}(?:\.\d+)?$/;
  if (observer.events.some(event => !timestampPattern.test(String(event?.timestamp || '')) || !String(event?.fact || '').trim())) {
    throw new Error(`${test.name} Observer emitted an event without a valid timestamp.`);
  }
  const facts = observer.facts;
  const requiredCapEvidence = [];
  if (observerOneFootOnly(facts)) requiredCapEvidence.push('oneFootOnly');
  if (test.name === 'Juggling' && observerNoJugglingVariation(facts)) requiredCapEvidence.push('noJugglingVariation');
  if (test.name === 'Juggling' && facts.toeDominant) requiredCapEvidence.push('toeDominant');
  if (test.name === 'Shooting' && facts.toeStrikeMainContact) requiredCapEvidence.push('toeStrikeMainContact');
  if (test.name === 'Shooting' && facts.plantFootConsistentlyWrong) requiredCapEvidence.push('plantFootConsistentlyWrong');
  for (const cap of requiredCapEvidence) {
    if (!observer.events.some(event => event.timestamp === observer.capEvidence?.[cap])) {
      throw new Error(`${test.name} Observer cap fact ${cap} has no supporting timestamp.`);
    }
  }
  if (test.name === 'Shooting' && !(Number(observer.facts.powerShotReps) > 0)) {
    throw new Error('Observer marked the clip usable but found no normal power-shot reps.');
  }
  if (test.name === 'First Touch' && (!Array.isArray(observer.facts.firstTouchSubtypesShown) || observer.facts.firstTouchSubtypesShown.length === 0)) {
    throw new Error('Observer marked the clip usable but found no gradable first-touch subtype.');
  }
  return true;
}

function coachAssessmentPrompt(test, observer) {
  return `You are Pass 2, the Standard v0 soccer assessment coach. Score ONLY from the supplied Observer facts; you cannot view the video and must not add facts. Return only strict JSON. Every evidence claim must cite a timestamp present in Observer events. If facts do not support a claim, omit it. Do not infer age, position, player role, playing style, or game performance.
TEST: ${test.name}
STANDARD v0 anchors: ${STANDARD_V0[test.name]}
Universal score bands: 0-34=L1, 35-49=L2, 50-64=L3, 65-79=L4, 80-89=L5, 90-100=L6. Assign a level from the standard met, then a 0-100 score consistent with that level. Name the weakest element and cite its timestamp. Return {"level":1,"score":0,"weakestElement":{"name":"","timestamp":"mm:ss"},"evidence":[{"timestamp":"mm:ss","claim":"fact-grounded graded observation"}],"subtypes":{}}. For First Touch ONLY: return subtypes for each shown subtype key ground, air, thighChest, directional, each {"level":1,"score":0,"weakestElement":{"name":"","timestamp":"mm:ss"},"evidence":[{"timestamp":"mm:ss","claim":"..."}]}; do not score unseen subtypes. First Touch top-level score/level may be null; server derives its test score as the arithmetic mean of shown subtype scores while preserving each subtype result. Observer facts: ${JSON.stringify(observer)}.`;
}

function validateCoachResult(result, test, observer) {
  const validEvidence = rows => Array.isArray(rows) && rows.length > 0 && rows.every(row =>
    observer.events.some(event => event.timestamp === row.timestamp) && String(row.claim || '').trim()
  );
  const validateScore = score => Number.isInteger(score?.level) && score.level >= 1 && score.level <= 6 &&
    Number.isFinite(Number(score.score)) && Number(score.score) >= 0 && Number(score.score) <= 100 &&
    scoreLevel(Number(score.score)) === score.level && String(score.weakestElement?.name || '').trim() &&
    observer.events.some(event => event.timestamp === score.weakestElement.timestamp) && validEvidence(score.evidence);
  if (test.name !== 'First Touch') {
    if (!validateScore(result)) throw new Error(`${test.name} Coach output failed score/evidence validation.`);
    return result;
  }
  const shown = observer.facts.firstTouchSubtypesShown;
  const subtypes = result?.subtypes || {};
  const validKeys = { ground: 'ground', air: 'air', 'thigh/chest': 'thighChest', thigh: 'thighChest', chest: 'thighChest', thighchest: 'thighChest', directional: 'directional' };
  const normalized = {};
  for (const label of shown) {
    const key = validKeys[String(label).toLowerCase()];
    if (!key || !validateScore(subtypes[key])) continue;
    normalized[key] = subtypes[key];
  }
  if (!Object.keys(normalized).length) throw new Error('First Touch Coach output has no valid shown subtype scores.');
  return { subtypes: normalized };
}

function scoreLevel(score) {
  if (score < 35) return 1;
  if (score < 50) return 2;
  if (score < 65) return 3;
  if (score < 80) return 4;
  if (score < 90) return 5;
  return 6;
}

function applyAssessmentCaps(test, observer, score) {
  const facts = observer.facts;
  const caps = [];
  if (observerOneFootOnly(facts) && ['Juggling', 'Dribbling', 'Passing'].includes(test.name)) caps.push({ level: 2, reason: 'one foot only' });
  if (test.name === 'Juggling') {
    if (observerNoJugglingVariation(facts)) caps.push({ level: 4, reason: 'no variation: one surface and one height' });
    if (facts.toeDominant) caps.push({ level: 3, reason: 'toe-dominant contact' });
  }
  if (test.name === 'Shooting') {
    if (facts.toeStrikeMainContact) caps.push({ level: 2, reason: 'toe strike is the main contact' });
    if (facts.plantFootConsistentlyWrong) caps.push({ level: 3, reason: 'plant foot consistently wrong' });
  }
  const cap = caps.reduce((lowest, item) => Math.min(lowest, item.level), 6);
  const level = Math.min(score.level, cap);
  const scoreBands = { 1: [0, 34], 2: [35, 49], 3: [50, 64], 4: [65, 79], 5: [80, 89], 6: [90, 100] };
  const capEvidenceKey = {
    'one foot only': 'oneFootOnly', 'no variation: one surface and one height': 'noJugglingVariation',
    'toe-dominant contact': 'toeDominant', 'toe strike is the main contact': 'toeStrikeMainContact',
    'plant foot consistently wrong': 'plantFootConsistentlyWrong',
  };
  const bounds = scoreBands[level];
  const adjustedScore = level < score.level ? Math.min(bounds[1], Math.max(bounds[0], Number(score.score))) : Number(score.score);
  return {
    ...score, level, score: adjustedScore,
    capsApplied: caps.filter(item => item.level === cap).map(item => ({
      reason: item.reason, timestamp: observer.capEvidence?.[capEvidenceKey[item.reason]],
    })),
  };
}

function scoredResultForTest(test, coachResult, observer) {
  if (test.name !== 'First Touch') return applyAssessmentCaps(test, observer, coachResult);
  const subtypes = Object.fromEntries(Object.entries(coachResult.subtypes).map(([key, score]) => [key, applyAssessmentCaps(test, observer, score)]));
  const scores = Object.values(subtypes).map(result => Number(result.score));
  const score = Number((scores.reduce((sum, item) => sum + item, 0) / scores.length).toFixed(1));
  const weakest = Object.entries(subtypes).sort((a, b) => a[1].score - b[1].score)[0];
  return {
    level: scoreLevel(score), score,
    weakestElement: { name: `${weakest[0]}: ${weakest[1].weakestElement.name}`, timestamp: weakest[1].weakestElement.timestamp },
    evidence: Object.values(subtypes).flatMap(result => result.evidence),
    subtypes,
  };
}

function safeAssessmentDiagnostic(error) {
  return String(error?.message || error || 'Unknown grading error.')
    .replace(/(api[_-]?key|x-goog-api-key|\bkey\b|authorization|access[_-]?token|secret)(\s*[:=]\s*)\S+/gi, '$1$2[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .slice(0, 1200);
}

function assessmentFailureReason(stage, errorMessage, observerReason = null) {
  if (observerReason) return `${observerReason} Please re-film this test.`;
  if (stage === 'video fetch') return 'We could not load this saved clip for grading. Your upload is still saved; retry grading without re-uploading.';
  if (stage === 'observer call') return 'Our Observer could not process this saved clip. Your upload is still saved; retry grading without re-uploading.';
  if (stage === 'observer validation') return 'Our Observer response could not be validated. Your upload is still saved; retry grading without re-uploading.';
  if (stage === 'coach') return 'Our Coach could not score the observed facts. Your upload is still saved; retry grading without re-uploading.';
  if (stage === 'caps') return 'We could not finish applying the grading rules. Your upload is still saved; retry grading without re-uploading.';
  return 'We could not complete this grade. Your uploads are still saved; retry grading without re-uploading.';
}

async function saveAssessmentGradeFailure(userId, gradeId, test, stage, error, observerReason = null, refilmRequired = false) {
  const safeObserverReason = observerReason ? safeAssessmentDiagnostic(observerReason) : null;
  const detail = {
    testNumber: test.n,
    testName: test.name,
    stage,
    errorMessage: safeAssessmentDiagnostic(error),
    observerReason: safeObserverReason,
    refilmRequired,
    reason: refilmRequired
      ? (safeObserverReason ? `${safeObserverReason} Please re-film this test.` : 'The Observer marked this test unusable but did not provide a reason. Please re-film this test.')
      : assessmentFailureReason(stage, error),
  };
  await pool.query(
    `UPDATE assessment_grades SET grade_status='failed', grade_error=$2, failure_detail=$3::jsonb,
     test_results='{}'::jsonb, overall_score=NULL, overall_level=NULL, score_spread='{}'::jsonb, updated_at=$4
     WHERE id=$1 AND user_id=$5`,
    [gradeId, detail.reason, JSON.stringify(detail), Date.now(), userId]
  );
  console.error(`[BK] Assessment grade ${gradeId} failed at test ${test.n} (${test.name}), stage ${stage}: ${detail.errorMessage}`);
}

async function setAssessmentReadFailed(userId, analysisId, reason) {
  await pool.query(
    `UPDATE analyses SET analysis_status = 'failed', analysis_error = $1
     WHERE id = $2 AND user_id = $3 AND assessment_submission = TRUE AND analysis_status = 'complete'`,
    [reason, analysisId, userId]
  );
}

async function gradeAssessmentSet(userId, gradeId, sourceRows) {
  let currentTest = ASSESSMENT_SKILLS[0];
  let currentStage = 'observer call';
  try {
    const testResults = {};
    for (const test of ASSESSMENT_SKILLS) {
      currentTest = test;
      currentStage = 'video fetch';
      const source = sourceRows[test.n];
      currentStage = 'observer call';
      const observer = await generateAssessmentJson(source.video_url, assessmentObserverPrompt(test, source), `assessment-observer-${test.n}`, 'observer call');
      currentStage = 'observer validation';
      if (observer?.usable === false) {
        const observerReason = String(observer.unusableReason || '').trim() || null;
        if (!observerReason) throw new Error('Observer marked the clip unusable without providing an unusableReason.');
        const reason = observerReason;
        await setAssessmentReadFailed(userId, source.id, reason);
        await saveAssessmentGradeFailure(userId, gradeId, test, currentStage,
          new Error('Observer marked the clip unusable.'), observerReason, true);
        return;
      }
      validateObserverFacts(observer, test);
      currentStage = 'coach';
      const coachRaw = await generateAssessmentJson(null, coachAssessmentPrompt(test, observer), `assessment-coach-${test.n}`, 'coach');
      const coach = validateCoachResult(coachRaw, test, observer);
      currentStage = 'caps';
      testResults[test.n] = scoredResultForTest(test, coach, observer);
    }
    const scores = ASSESSMENT_SKILLS.map(test => Number(testResults[test.n].score));
    const overallScore = Number((scores.reduce((sum, score) => sum + score, 0) / scores.length).toFixed(1));
    const overallLevel = scoreLevel(overallScore);
    const scoreSpread = { lowest: Math.min(...scores), highest: Math.max(...scores), difference: Math.max(...scores) - Math.min(...scores) };
    await pool.query(
      `UPDATE assessment_grades SET test_results=$2::jsonb, overall_score=$3, overall_level=$4,
       score_spread=$5::jsonb, grade_status='complete', grade_error=NULL, failure_detail=NULL, plan_entitled=TRUE, updated_at=$6 WHERE id=$1`,
      [gradeId, JSON.stringify(testResults), overallScore, overallLevel, JSON.stringify(scoreSpread), Date.now()]
    );
    try { await buildPlanFromStoredGrade(userId, gradeId); }
    catch (planError) {
      console.error(`[BK] Could not build plan for grade ${gradeId}:`, planError);
      try {
        await pool.query(
          `INSERT INTO assessment_plans (id,user_id,grade_id,plan_data,plan_status,created_at,updated_at)
           VALUES ($1,$2,$3,'{}'::jsonb,'failed',$4,$4) ON CONFLICT (grade_id) DO NOTHING`,
          [uuidv4(), userId, gradeId, Date.now()]
        );
      } catch (statusError) {
        console.error(`[BK] Could not record plan failure for grade ${gradeId}:`, statusError);
      }
    }
  } catch (error) {
    const stage = error?.assessmentStage || currentStage;
    try { await saveAssessmentGradeFailure(userId, gradeId, currentTest, stage, error); }
    catch (saveError) {
      console.error(`[BK] Assessment grade ${gradeId} failed at test ${currentTest.n} (${currentTest.name}), stage ${stage}; failure detail could not be stored: ${safeAssessmentDiagnostic(saveError)}`);
    }
  }
}

async function maybeStartAssessmentGrade(userId, { retryFailed = false } = {}) {
  const items = (await getAnalysesByUser(userId)).filter(item => item.assessmentSubmission === true);
  const latestByTest = {};
  for (const item of items) {
    const testNumber = assessmentSkillNumber(item);
    if (testNumber && !latestByTest[testNumber]) latestByTest[testNumber] = item;
  }
  const sourceRows = {};
  for (const test of ASSESSMENT_SKILLS) {
    const item = latestByTest[test.n];
    if (!item || item.analysis_status !== 'complete' || !item.video_url) return;
    sourceRows[test.n] = item;
  }
  const sourceIds = ASSESSMENT_SKILLS.map(test => sourceRows[test.n].id);
  const sourceKey = sourceIds.join(':');
  const newGradeId = uuidv4();
  const inserted = await pool.query(
    `INSERT INTO assessment_grades (id, user_id, source_key, source_analysis_ids, standard_version, grade_status, created_at, updated_at)
     VALUES ($1,$2,$3,$4::jsonb,'v0','grading',$5,$5)
     ON CONFLICT (user_id, source_key) DO NOTHING RETURNING id`,
    [newGradeId, userId, sourceKey, JSON.stringify(sourceIds), Date.now()]
  );
  let gradeId = inserted.rows[0]?.id || null;
  if (!gradeId && retryFailed) {
    const retry = await pool.query(
      `UPDATE assessment_grades SET grade_status='grading', grade_error=NULL, failure_detail=NULL,
       test_results='{}'::jsonb, overall_score=NULL, overall_level=NULL, score_spread='{}'::jsonb, updated_at=$3
       WHERE user_id=$1 AND source_key=$2 AND grade_status='failed' RETURNING id`,
      [userId, sourceKey, Date.now()]
    );
    gradeId = retry.rows[0]?.id || null;
  }
  if (gradeId) {
    setImmediate(() => {
      void gradeAssessmentSet(userId, gradeId, sourceRows).catch(error =>
        console.error(`[BK] Assessment grade ${gradeId} worker failed:`, error)
      );
    });
  }
}

async function seedPlanDrillCatalog() {
  for (const drill of PLAN_DRILL_CATALOG) {
    await pool.query(
      `INSERT INTO drill_catalog (id,test,weakness,level_min,level_max,drill_name,setup,pattern,form_points,acceptable_substitutions,video_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,NULL) ON CONFLICT (id) DO NOTHING`,
      [drill.id, drill.test, drill.weakness, drill.min, drill.max, drill.name, drill.setup, drill.pattern,
       JSON.stringify(drill.points), JSON.stringify(drill.substitutions)]
    );
  }
}

function planWeaknessKey(testName, weakness, subtype = null) {
  if (testName === 'First Touch') {
    const key = String(subtype || weakness || 'general').toLowerCase().replace(/[ /]+/g, '_');
    return key === 'thighchest' ? 'thigh_chest' : key;
  }
  const text = String(weakness || '').toLowerCase();
  if (/weak foot|weak-foot|left foot|right foot/.test(text)) return 'weak_foot';
  if (testName === 'Juggling' && /variation|surface|height|range/.test(text)) return 'variation';
  if (testName === 'Dribbling' && /close|control|touch distance|ball distance/.test(text)) return 'close_control';
  if (testName === 'Shooting' && /plant|foot position/.test(text)) return 'plant_foot';
  if (testName === 'Shooting' && /placement|accuracy|target|corner/.test(text)) return 'placement';
  if (testName === 'Passing' && /weight|pace/.test(text)) return 'weight';
  if (testName === 'Passing' && /accuracy|target|direction/.test(text)) return 'accuracy';
  return 'general';
}

function planTarget(testName, level, subtype = null) {
  const next = Math.min(6, Number(level) + 1);
  const targets = {
    Juggling: {
      1:'Reach 50 touches in place with the ball below the knees, then add the one-foot walk as control holds.',
      2:'Alternate feet for a 30-touch streak below the waist in 3 sessions in a row.',
      3:'In one 45-second take, alternate by default without bounce resets and add surface and height changes.',
      4:'Show 3 surfaces and 2 heights inside one 45-second take.',
      5:'Land a creative pattern inside a 45-second take without the rhythm breaking.',
    },
    Dribbling: {
      1:'In a 30–45 second run, use both feet through turns, keep the ball within one step, and bring the head up at least twice.',
      2:'Keep control through tight cone gaps, change pace slow-slow-fast, chain 2 moves, and carry half the run with the weak foot.',
      3:'In a 30–45 second run, hold full speed in tight spaces, chain 2 or more moves, and keep the head up throughout.',
      4:'At game speed, use deceptive moves to both sides and play the ball out of pressure while keeping the head up.',
      5:'At full speed, combine surfaces and creative moves without control limiting the move choice.',
    },
    Shooting: {
      1:'Across a 30–45 second power-shot clip, plant beside the ball, point at the target, strike with the laces, and follow through toward it.',
      2:'Across a 30–45 second clip, use a locked ankle and laces on most reps, plant consistently, and keep the shot down.',
      3:'Add power and intentional placement under a clock; include first-time or moving strikes with either foot.',
      4:'Strike at full power off movement, place into a chosen corner, and make the weak-foot shot credible.',
      5:'Repeat pro-level power and placement with both feet and matching mechanics at full speed.',
    },
    'First Touch': {
      1:'Progress to a one-touch cushion that keeps the ball close; repeat the shown subtype in the 30–45 second test take.',
      2: subtype === 'air' ? 'Bring 8 of 10 dropped balls down without a chase step.' : 'Progress the shown subtype to a one-touch cushion that stays close or moves into chosen space.',
      3:'For the shown subtype, make the touch purposeful and keep the ball close under the same 30–45 second test setup.',
      4:'Direct the first touch into space and move with the next stride; settle air service without a bounce on most reps.',
      5:'Handle driven or lofted service at speed and redirect it in one touch into the next action.',
    },
    Passing: {
      1:'Reach the target at 15 yards with a one-touch set and standing pass; train both feet in the 3-right / 3-left pattern.',
      2:'Use both feet consistently within 15 yards, then extend target passes toward 25 yards while varying weight.',
      3:'Hit 6 of 6 target passes with both feet and place the plant foot correctly on 5 of 6.',
      4:'Build one-touch wall flow at tempo; drive or soften the pass on demand and make weak-foot quality near-identical.',
      5:'At the test distance, vary pass weight and direction with either foot and keep misses rare and small.',
    },
  };
  return { targetLevel: next, text: Number(level) >= 6 ? 'Maintain this test at Level 6; level changes only at retest.' : targets[testName]?.[Number(level)] || 'Work the next step in this skill lane, then prove it at retest.' };
}

async function findPlanDrill(testName, weakness, level) {
  const { rows } = await pool.query(
    `SELECT * FROM drill_catalog WHERE test=$1 AND weakness IN ($2,'general')
     AND $3 BETWEEN level_min AND level_max
     ORDER BY CASE WHEN weakness=$2 THEN 0 ELSE 1 END LIMIT 1`,
    [testName, weakness, level]
  );
  const row = rows[0];
  if (!row) throw new Error(`No drill catalog entry for ${testName} (${weakness}) at level ${level}.`);
  return {
    id: row.id, name: row.drill_name, test: row.test, weakness: row.weakness,
    levelRange: { min: row.level_min, max: row.level_max },
    setup: row.setup, pattern: row.pattern,
    formPoints: row.form_points || [], acceptableSubstitutions: row.acceptable_substitutions || [],
    videoUrl: row.video_url || null,
  };
}

async function buildPlanFromStoredGrade(userId, gradeId) {
  const { rows: gradeRows } = await pool.query(
    `SELECT * FROM assessment_grades WHERE id=$1 AND user_id=$2 AND grade_status='complete'`,
    [gradeId, userId]
  );
  const grade = gradeRows[0];
  if (!grade) throw new Error('Stored completed grade was not found.');
  const existing = await pool.query('SELECT id FROM assessment_plans WHERE grade_id=$1', [gradeId]);
  if (existing.rowCount) return;

  const testResults = grade.test_results || {};
  const ordered = ASSESSMENT_SKILLS.map(test => ({ test, result:testResults[String(test.n)] }))
    .filter(item => item.result && Number.isFinite(Number(item.result.score)))
    .sort((a,b) => Number(a.result.score) - Number(b.result.score));
  if (ordered.length !== 5) throw new Error('Stored grade does not contain all five test results.');

  const profile = await getProfile(userId);
  const schedule = profile.schedule && typeof profile.schedule === 'object' ? profile.schedule : {};
  const suppliedDays = Array.isArray(profile.availableDays) ? profile.availableDays
    : Array.isArray(schedule.days) ? schedule.days : [];
  const requestedDays = Number(profile.daysPerWeek || schedule.daysPerWeek || suppliedDays.length || 4);
  const daysPerWeek = Math.max(2, Math.min(6, Number.isFinite(requestedDays) ? requestedDays : 4));
  const defaultDays = ['Monday','Tuesday','Thursday','Saturday'];
  const trainingDays = (suppliedDays.length ? suppliedDays : defaultDays).slice(0, daysPerWeek);
  const rawMinutes = Number(profile.minutesPerDay || schedule.minutesPerDay || 20);
  const minutesPerDay = Math.max(15, Math.min(45, Number.isFinite(rawMinutes) ? rawMinutes : 20));
  const warmupMinutes = Math.round(minutesPerDay * 0.15);
  const mainMinutes = Math.round(minutesPerDay * 0.60);
  const finisherMinutes = minutesPerDay - warmupMinutes - mainMinutes;

  const weakAreas = [];
  for (const { test, result } of ordered.slice(0,2)) {
    let subtype = null;
    let weakness = result.weakestElement?.name || result.weakestElement || 'general';
    let level = Number(result.level);
    if (test.name === 'First Touch' && result.subtypes && Object.keys(result.subtypes).length) {
      const weakestSubtype = Object.entries(result.subtypes).sort((a,b) => Number(a[1].score) - Number(b[1].score))[0];
      subtype = weakestSubtype[0];
      weakness = weakestSubtype[1].weakestElement?.name || subtype;
      level = Number(weakestSubtype[1].level);
    }
    const weaknessKey = planWeaknessKey(test.name, weakness, subtype);
    const drill = await findPlanDrill(test.name, weaknessKey, level);
    weakAreas.push({ testNumber:test.n, test:test.name, subtype, weakness, weaknessKey, level, score:Number(result.score), target:planTarget(test.name,level,subtype), drill });
  }

  const weakTestNumbers = new Set(weakAreas.map(area => area.testNumber));
  const strengths = [];
  for (const { test, result } of ordered.filter(item => !weakTestNumbers.has(item.test.n))) {
    const drill = await findPlanDrill(test.name, 'general', Number(result.level));
    strengths.push({ testNumber:test.n, test:test.name, level:Number(result.level), score:Number(result.score), drill });
  }

  const sessions = [];
  for (let week = 1; week <= 3; week++) {
    for (let dayIndex = 0; dayIndex < trainingDays.length; dayIndex++) {
      const main = weakAreas[(week - 1 + dayIndex) % weakAreas.length];
      const finisher = weakAreas.find(area => area !== main);
      const strength = strengths.length ? strengths[(week - 1 + dayIndex) % strengths.length] : null;
      sessions.push({
        week, day:trainingDays[dayIndex], dayNumber:(week - 1) * 7 + dayIndex + 1,
        warmup:{ minutes:warmupMinutes, focus:'Warm-up touches and movement prep.', challenge:strength ? { test:strength.test, level:strength.level, drill:strength.drill } : null },
        main:{ minutes:mainMinutes, focus:main, drill:main.drill },
        finisher:{ minutes:finisherMinutes, focus:finisher, drill:finisher.drill },
      });
    }
  }

  const overallLevel = Number(grade.overall_level);
  const planData = {
    standardVersion:grade.standard_version,
    road:{ currentLevel:overallLevel, nextLevel:overallLevel < 6 ? overallLevel + 1 : 6, title:overallLevel < 6 ? `Road to Level ${overallLevel + 1}` : 'Maintain Level 6' },
    cycle:{ weeks:3, daysPerWeek:trainingDays.length, minutesPerDay, warmupMinutes, mainMinutes, finisherMinutes, trainingDays },
    targets:weakAreas,
    strengths:strengths.map(item => ({ testNumber:item.testNumber, test:item.test, currentLevel:item.level, score:item.score, challengeDrill:item.drill })),
    weeks:[1,2,3].map(week => ({ week, sessions:sessions.filter(session => session.week === week) })),
    thisWeek:sessions.filter(session => session.week === 1),
    retestDay:{ dayNumber:21, afterWeeks:3, tests:ASSESSMENT_SKILLS.map(test => test.name), standardVersion:grade.standard_version, levelChangesOnlyAtRetest:true },
  };
  const now = Date.now();
  await pool.query(
    `INSERT INTO assessment_plans (id,user_id,grade_id,plan_data,plan_status,created_at,updated_at)
     VALUES ($1,$2,$3,$4::jsonb,'complete',$5,$5) ON CONFLICT (grade_id) DO NOTHING`,
    [uuidv4(), userId, gradeId, JSON.stringify(planData), now]
  );
  await pool.query(`UPDATE assessment_grades SET plan_entitled=TRUE, updated_at=$2 WHERE id=$1`, [gradeId, now]);
}

async function updatePlayerStats(userId, item) {
  try {
    const now = Date.now();
    const ts = item.created_at || now;
    const d = new Date(ts);
    const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

    const primarySkill = item.skillFocus || null;
    const secondary = Array.isArray(item.secondarySkills) ? item.secondarySkills.filter(Boolean) : [];
    const allSkills = primarySkill ? [primarySkill, ...secondary] : secondary;
    const level = item.currentLevel || null;

    const { rows } = await pool.query('SELECT * FROM player_stats WHERE user_id = $1', [userId]);
    const existing = rows[0] || null;

    const skillFreq     = existing?.skill_frequency   || {};
    const skillLevels   = existing?.skill_levels      || {};
    const skillLastSeen = existing?.skill_last_seen   || {};
    const monthlyAct    = existing?.monthly_activity  || {};

    for (const sk of allSkills) {
      if (!sk) continue;
      skillFreq[sk] = (skillFreq[sk] || 0) + 1;
    }
    if (primarySkill && level) skillLevels[primarySkill] = level;
    if (primarySkill) skillLastSeen[primarySkill] = ts;

    if (!monthlyAct[monthKey]) monthlyAct[monthKey] = { sessions: 0, skills: [] };
    monthlyAct[monthKey].sessions += 1;
    if (primarySkill && !monthlyAct[monthKey].skills.includes(primarySkill)) {
      monthlyAct[monthKey].skills.push(primarySkill);
    }

    const totalAnalyses = (existing?.total_analyses || 0) + 1;

    await pool.query(
      `INSERT INTO player_stats
         (user_id, total_analyses, skill_frequency, skill_levels, skill_last_seen,
          monthly_activity, last_analysis_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8)
       ON CONFLICT (user_id) DO UPDATE SET
         total_analyses   = $2,
         skill_frequency  = $3::jsonb,
         skill_levels     = $4::jsonb,
         skill_last_seen  = $5::jsonb,
         monthly_activity = $6::jsonb,
         last_analysis_at = $7,
         updated_at       = $8`,
      [userId, totalAnalyses,
       JSON.stringify(skillFreq), JSON.stringify(skillLevels),
       JSON.stringify(skillLastSeen), JSON.stringify(monthlyAct),
       ts, now]
    );
    console.log(`[BK] updatePlayerStats OK for user ${userId} - total: ${totalAnalyses}`);
  } catch (e) {
    console.error('[BK] updatePlayerStats error (non-fatal):', e.message);
  }
}

async function deleteAnalysis(userId, analysisId) {
  const { rowCount } = await pool.query(
    'DELETE FROM analyses WHERE id = $1 AND user_id = $2', [analysisId, userId]
  );
  return rowCount > 0;
}

async function getAnalysisCount(userId) {
  try {
    const { rows } = await pool.query(
      'SELECT COUNT(*) as count FROM analyses WHERE user_id = $1 AND assessment_submission = FALSE', [userId]
    );
    return parseInt(rows[0].count, 10);
  } catch (e) {
    console.error('[BK] getAnalysisCount error (table may not exist yet):', e.message);
    return 0;
  }
}

async function insertClip(userId, clip) {
  await pool.query(
    `INSERT INTO clips (user_id, url, public_id, created_at, bytes, duration, width, height, format)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [userId, clip.url, clip.public_id, clip.created_at, clip.bytes, clip.duration, clip.width, clip.height, clip.format]
  );
}

async function getClipCount(userId) {
  const { rows } = await pool.query(
    'SELECT COUNT(*) as count FROM clips WHERE user_id = $1', [userId]
  );
  return parseInt(rows[0].count, 10);
}

function toMs(value) {
  if (!value) return 0;
  if (value instanceof Date) return value.getTime();
  const asNum = Number(value);
  if (!Number.isNaN(asNum) && asNum > 0) {
    // Handle both seconds and milliseconds epoch inputs.
    return asNum > 1e12 ? asNum : asNum * 1000;
  }
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? 0 : parsed;
}

/* ---------- Token Blacklist ---------- */
const tokenBlacklist = new Set();

function auth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return res.status(401).json({ ok: false, error: 'Missing token' });
    
    // Check if token is blacklisted
    if (tokenBlacklist.has(token)) {
      return res.status(401).json({ ok: false, error: 'Token has been invalidated' });
    }
    
    const payload = jwt.verify(token, JWT_SECRET);
    req.userId = payload.sub;
    req.token = token; // Store token for logout
    next();
  } catch {
    res.status(401).json({ ok: false, error: 'Invalid token' });
  }
}

/* ---------- Gemini AI client ---------- */
const genAI       = GEMINI_KEY ? new GoogleGenerativeAI(GEMINI_KEY) : null;
const fileManager = GEMINI_KEY ? new GoogleAIFileManager(GEMINI_KEY) : null;
const GEMINI_MODELS = ['gemini-3-flash-preview', 'gemini-3.1-flash-lite-preview', 'gemini-2.5-flash'];

function getGeminiErrorText(err) {
  return String(err?.message || err?.error || err || '');
}

function isGeminiRetryable(err) {
  const text = getGeminiErrorText(err).toLowerCase();
  return err?.status === 429 || err?.status === 503 ||
    text.includes('429') ||
    text.includes('resource exhausted') ||
    text.includes('quota') ||
    text.includes('temporarily unavailable') ||
    text.includes('deadline exceeded') ||
    text.includes('503');
}

async function generateGeminiContent(contentParts, label = 'request') {
  let lastErr = null;
  for (const modelName of GEMINI_MODELS) {
    const model = genAI.getGenerativeModel({ model: modelName });
    const maxRetries = 3;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const result = await model.generateContent(contentParts);
        return { result, modelName };
      } catch (err) {
        lastErr = err;
        const retryable = isGeminiRetryable(err);
        if (!retryable || attempt === maxRetries) break;
        const waitMs = Math.min(30000, 4000 * attempt);
        console.log(`[BK] Gemini ${label} retry (${modelName}) ${attempt}/${maxRetries} in ${Math.round(waitMs / 1000)}s: ${getGeminiErrorText(err)}`);
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
    console.log(`[BK] Gemini model fallback: ${modelName} failed, trying next model...`);
  }
  throw lastErr || new Error('Gemini request failed');
}

/* ---------- Video helpers for Gemini ---------- */
function detectMimeType(url) {
  if (url.match(/\.mov(\?|$)/i))  return 'video/mov';
  if (url.match(/\.webm(\?|$)/i)) return 'video/webm';
  if (url.match(/\.avi(\?|$)/i))  return 'video/avi';
  return 'video/mp4';
}

async function uploadVideoToGemini(videoUrl, videoData) {
  const tmpPath = path.join(os.tmpdir(), `bk-${Date.now()}.mp4`);
  let mimeType = 'video/mp4';

  try {
    if (videoData && videoData.startsWith('data:video/')) {
      // Base64 video from local upload
      const match = videoData.match(/^data:(video\/[^;]+);base64,(.+)$/);
      if (!match) throw new Error('Invalid base64 video data');
      mimeType = match[1];
      fs.writeFileSync(tmpPath, Buffer.from(match[2], 'base64'));
      console.log(`[BK] Wrote local video to temp file (${mimeType})`);
    } else if (videoUrl) {
      // Download from URL (Cloudinary or direct)
      mimeType = detectMimeType(videoUrl);
      console.log(`[BK] Downloading video from URL (${mimeType})...`);
      const resp = await fetch(videoUrl);
      if (!resp.ok) throw new Error(`Failed to download video: ${resp.status}`);
      const buffer = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(tmpPath, buffer);
      console.log(`[BK] Downloaded video: ${Math.round(buffer.length / 1024)}KB`);
    } else {
      throw new Error('No video URL or data provided');
    }

    // Upload to Gemini File API
    console.log('[BK] Uploading video to Gemini...');
    const uploadResult = await fileManager.uploadFile(tmpPath, {
      mimeType,
      displayName: `training-${Date.now()}`,
    });

    // Wait for Gemini to finish processing the video
    let file = uploadResult.file;
    console.log(`[BK] Gemini file state: ${file.state}`);
    while (file.state === 'PROCESSING') {
      await new Promise(r => setTimeout(r, 2000));
      file = await fileManager.getFile(file.name);
      console.log(`[BK] Gemini file state: ${file.state}`);
    }
    if (file.state === 'FAILED') {
      throw new Error('Gemini could not process the video file.');
    }

    console.log(`[BK] Video ready: ${file.uri}`);
    return file;
  } finally {
    // Clean up temp file
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  }
}

/* ---------- Misc ---------- */
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

async function buildHealthPayload() {
  const startedAt = Date.now();
  try {
    await pool.query('SELECT 1');
    return {
      ok: true,
      service: 'ball-knowledge-api',
      uptimeSec: Number(process.uptime().toFixed(1)),
      db: 'up',
      geminiConfigured: !!genAI,
      stripeConfigured: !!STRIPE_SECRET,
      resendConfigured: !!RESEND_KEY,
      checkedInMs: Date.now() - startedAt,
      now: new Date().toISOString(),
    };
  } catch (e) {
    return {
      ok: false,
      service: 'ball-knowledge-api',
      uptimeSec: Number(process.uptime().toFixed(1)),
      db: 'down',
      error: e.message || 'DB health check failed',
      checkedInMs: Date.now() - startedAt,
      now: new Date().toISOString(),
    };
  }
}

app.get('/healthz', async (_req, res) => {
  const health = await buildHealthPayload();
  return res.status(health.ok ? 200 : 503).json(health);
});

app.get('/readyz', async (_req, res) => {
  const health = await buildHealthPayload();
  return res.status(health.ok ? 200 : 503).json(health);
});

app.get('/api/health', async (_req, res) => {
  const health = await buildHealthPayload();
  return res.status(health.ok ? 200 : 503).json(health);
});

app.get('/api/test', (_req, res) =>
  res.json({ ok: true, message: 'Test route working!', timestamp: new Date().toISOString() }),
);

app.post('/api/test-ai', async (req, res) => {
  try {
    if (!genAI) {
      return res.status(400).json({ ok: false, error: 'Gemini API key not configured' });
    }
    const { result, modelName } = await generateGeminiContent('Give me one quick soccer training tip in 2 sentences.', 'test-ai');
    const message = result.response.text();
    res.json({ ok: true, message, model: modelName });
  } catch (error) {
    const msg = getGeminiErrorText(error);
    console.error('[BK] test-ai error:', msg);
    if (isGeminiRetryable(error)) {
      return res.status(503).json({
        ok: false,
        error: 'Gemini quota/rate limit reached. Please retry in a minute or verify billing is enabled on your Google AI project.',
        detail: msg,
      });
    }
    res.status(500).json({ ok: false, error: msg });
  }
});

/* ==================================================================== */
/*                               AUTH                                   */
/* ==================================================================== */

async function sendWelcomeEmail(userName, userEmail) {
  if (!resend) {
    console.log('[BK] Resend not configured, skipping welcome email');
    return;
  }
  try {
    await resend.emails.send({
      from: 'Ball Knowledge <onboarding@resend.dev>',
      to: userEmail,
      subject: 'Welcome to Ball Knowledge!',
      html: `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#fdf3e3;font-family:'Space Grotesk',Arial,sans-serif;color:#141414">
          <tr><td align="center" style="padding:24px 12px">
            <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:3px solid #141414;box-shadow:6px 6px 0 #141414">
              <tr><td align="center" style="background-color:#ffdc58;border-bottom:3px solid #141414;padding:32px 24px">
                <p style="margin:0 0 8px;font-family:'Space Mono',ui-monospace,monospace;font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#141414">BALL KNOWLEDGE</p>
                <h1 style="margin:0;font-family:'Archivo Black','Arial Black',sans-serif;font-size:28px;line-height:1.1;letter-spacing:-1px;text-transform:uppercase;color:#141414">Welcome, ${userName}!</h1>
                <p style="margin:10px 0 0;font-size:15px;color:#141414">Personal Soccer Training Analysis</p>
              </td></tr>
              <tr><td style="padding:28px 24px;font-size:16px;line-height:1.7;color:#141414">
                <p style="margin:0 0 20px">Thank you for joining Ball Knowledge. You're all set to start analyzing your soccer training with AI-powered coaching feedback.</p>
                <p style="margin:0 0 24px">Upload a training video and our Gemini AI will watch the full clip, break down your technique, and give you personalized tips to improve your game.</p>
                <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:28px auto">
                  <tr><td align="center" bgcolor="#ffdc58" style="border:3px solid #141414;box-shadow:4px 4px 0 #141414;padding:13px 28px">
                    <a href="https://ballknowledge.up.railway.app" style="display:inline-block;font-family:'Archivo Black','Arial Black',sans-serif;font-size:15px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:#141414;text-decoration:none">Start Analyzing</a>
                  </td></tr>
                </table>
                <p style="margin:24px 0 0;border-top:2px solid #141414;padding-top:18px;text-align:center;font-family:'Space Mono',ui-monospace,monospace;font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#5c5546">Analyze. Improve. Dominate.</p>
              </td></tr>
            </table>
          </td></tr>
        </table>
      `,
    });
    console.log(`[BK] Welcome email sent to ${userEmail}`);
  } catch (err) {
    console.error('[BK] Failed to send welcome email:', err.message);
  }
}

app.post('/api/signup', async (req, res) => {
  try {
    const { name, email, password, age, dob } = req.body || {};
    if (!name || !email || !password || !age || !dob) {
      return res.status(400).json({ ok: false, error: 'All fields required' });
    }
    const existing = await findUser(email);
    if (existing) {
      return res.status(409).json({ ok: false, error: 'Email already registered' });
    }

    const id = uuidv4();
    const passHash = await bcrypt.hash(String(password), 10);
    const trimName = String(name).trim();
    const trimEmail = String(email).trim().toLowerCase();

    await createUser({ id, name: trimName, email: trimEmail, passHash, age: Number(age), dob: String(dob).trim() });

    sendWelcomeEmail(trimName, trimEmail);

    const token = jwt.sign(
      { sub: id, email: trimEmail, name: trimName },
      JWT_SECRET,
      { expiresIn: '30d' },
    );

    res.json({
      ok: true,
      token,
      user: { id, name: trimName, email: trimEmail },
    });
  } catch (e) {
    console.error('[BK] signup', e);
    res.status(500).json({ ok: false, error: 'Server error (signup)' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: 'Email and password required' });
    }

    const user = await findUser(email);
    if (!user) return res.status(401).json({ ok: false, error: 'Invalid credentials' });

    const hash = user.pass_hash || user.password_hash;
    if (!hash) return res.status(401).json({ ok: false, error: 'Account needs password reset' });
    const ok = await bcrypt.compare(String(password), hash);
    if (!ok) return res.status(401).json({ ok: false, error: 'Invalid credentials' });

    const token = jwt.sign(
      { sub: user.id, email: user.email, name: user.name },
      JWT_SECRET,
      { expiresIn: '30d' },
    );

    res.json({
      ok: true,
      token,
      user: { id: user.id, name: user.name, email: user.email },
    });
  } catch (e) {
    console.error('[BK] login', e);
    res.status(500).json({ ok: false, error: 'Server error (login)' });
  }
});

/* ---------- Password Reset ---------- */
const pendingResets = new Map(); // email -> { code, expiresAt }

app.post('/api/forgot-password', async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) return res.status(400).json({ ok: false, error: 'Email required' });

    const user = await findUser(email);
    if (!user) return res.json({ ok: true, message: 'If that email is registered, a reset code has been sent.' });

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    pendingResets.set(user.email, { code, expiresAt: Date.now() + 15 * 60 * 1000 });

    if (resend) {
      await resend.emails.send({
        from: 'Ball Knowledge <onboarding@resend.dev>',
        to: user.email,
        subject: 'Your Ball Knowledge Password Reset Code',
        html: `
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#fdf3e3;font-family:'Space Grotesk',Arial,sans-serif;color:#141414">
            <tr><td align="center" style="padding:24px 12px">
              <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:3px solid #141414;box-shadow:6px 6px 0 #141414">
                <tr><td align="center" style="background-color:#ffdc58;border-bottom:3px solid #141414;padding:30px 24px">
                  <p style="margin:0 0 8px;font-family:'Space Mono',ui-monospace,monospace;font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#141414">BALL KNOWLEDGE</p>
                  <h1 style="margin:0;font-family:'Archivo Black','Arial Black',sans-serif;font-size:24px;line-height:1.1;letter-spacing:-.5px;text-transform:uppercase;color:#141414">Password Reset</h1>
                </td></tr>
                <tr><td align="center" style="padding:28px 24px;font-size:15px;line-height:1.6;color:#141414">
                  <p style="margin:0 0 22px">Use this code to reset your password. It expires in 15 minutes.</p>
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px">
                    <tr><td align="center" bgcolor="#ffdc58" style="border:3px solid #141414;box-shadow:5px 5px 0 #141414;padding:20px 12px;font-family:'Space Mono',ui-monospace,monospace;font-size:36px;font-weight:700;letter-spacing:8px;color:#141414">${code}</td></tr>
                  </table>
                  <p style="margin:0;font-size:13px;color:#5c5546">If you didn't request this, you can ignore this email.</p>
                </td></tr>
              </table>
            </td></tr>
          </table>
        `,
      });
      console.log(`[BK] Password reset code sent to ${user.email}`);
    }

    res.json({ ok: true, message: 'If that email is registered, a reset code has been sent.' });
  } catch (e) {
    console.error('[BK] forgot-password error:', e);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const { email, code, newPassword } = req.body || {};
    if (!email || !code || !newPassword) {
      return res.status(400).json({ ok: false, error: 'Email, code, and new password required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters' });
    }

    const user = await findUser(email);
    if (!user) return res.status(400).json({ ok: false, error: 'Invalid email or code' });

    const reset = pendingResets.get(user.email);
    if (!reset || reset.code !== code) {
      return res.status(400).json({ ok: false, error: 'Invalid or expired code' });
    }
    if (Date.now() > reset.expiresAt) {
      pendingResets.delete(user.email);
      return res.status(400).json({ ok: false, error: 'Code has expired. Request a new one.' });
    }

    const newHash = await bcrypt.hash(String(newPassword), 10);
    await pool.query('UPDATE users SET pass_hash = $1 WHERE id = $2', [newHash, user.id]);
    pendingResets.delete(user.email);

    console.log(`[BK] Password reset for ${user.email}`);
    res.json({ ok: true, message: 'Password reset successfully. You can now log in.' });
  } catch (e) {
    console.error('[BK] reset-password error:', e);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

app.get('/api/me', auth, async (req, res) => {
  const u = await findUserById(req.userId);
  if (!u) return res.status(404).json({ ok: false, error: 'User not found' });
  res.json({ ok: true, user: { id: u.id, name: u.name, email: u.email } });
});

app.post('/api/logout', auth, (req, res) => {
  try {
    // Add token to blacklist
    if (req.token) {
      tokenBlacklist.add(req.token);
      console.log('[BK] Token blacklisted for user:', req.userId);
    }
    res.json({ ok: true, message: 'Logged out successfully' });
  } catch (e) {
    console.error('[BK] logout', e);
    res.status(500).json({ ok: false, error: 'Server error (logout)' });
  }
});

/* ==================================================================== */
/*                              PROFILE                                 */
/* ==================================================================== */

app.get('/api/profile', auth, async (req, res) => {
  const user = await findUserById(req.userId);
  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });
  const profile = await getProfile(req.userId);
  res.json({ ok: true, user: { id: user.id, name: user.name, email: user.email, age: user.age, dob: user.dob }, profile });
});

app.post('/api/profile', auth, async (req, res) => {
  const { name, age, dob, position, foot, height, weight } = req.body || {};
  const user = await findUserById(req.userId);
  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });
  const updates = {};
  if (name) updates.name = name;
  if (age) updates.age = Number(age);
  if (dob) updates.dob = dob;
  if (Object.keys(updates).length) await updateUser(req.userId, updates);
  await upsertProfile(req.userId, { position: position || null, foot: foot || null, height: Number(height) || null, weight: Number(weight) || null });
  const updatedUser = await findUserById(req.userId);
  const profile = await getProfile(req.userId);
  res.json({ ok: true, user: { id: updatedUser.id, name: updatedUser.name, email: updatedUser.email, age: updatedUser.age, dob: updatedUser.dob }, profile });
});

app.put('/api/profile', auth, async (req, res) => {
  await upsertProfile(req.userId, req.body || {});
  const user = await findUserById(req.userId);
  const profile = await getProfile(req.userId);
  res.json({ ok: true, user: { id: user.id, name: user.name, email: user.email, age: user.age, dob: user.dob }, profile });
});

/* ==================================================================== */
/*                                CLIPS                                  */
/* ==================================================================== */

app.post('/api/clip', auth, async (req, res) => {
  const { url, public_id, created_at, bytes, duration, width, height, format } = req.body || {};
  if (!url && !public_id) {
    return res.status(400).json({ ok: false, error: 'url or public_id required' });
  }
  const clip = {
    url: url || null, public_id: public_id || null,
    created_at: created_at || new Date().toISOString(),
    bytes: Number(bytes) || null, duration: Number(duration) || null,
    width: Number(width) || null, height: Number(height) || null, format: format || null,
  };
  await insertClip(req.userId, clip);
  const total = await getClipCount(req.userId);
  res.json({ ok: true, clip, total });
});

/* ==================================================================== */
/*                               LIBRARY                                 */
/* ==================================================================== */

app.get('/api/assessment-grade', auth, async (req, res) => {
  try {
    await maybeStartAssessmentGrade(req.userId);
    const { rows } = await pool.query(
      `SELECT standard_version, test_results, overall_score, overall_level, score_spread,
              grade_entitled, plan_entitled, grade_status, grade_error, failure_detail,
              source_analysis_ids, created_at
       FROM assessment_grades WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [req.userId]
    );
    const grade = rows[0];
    if (!grade) return res.json({ ok: true, grade: null });
    let failure = grade.failure_detail && typeof grade.failure_detail === 'object' ? grade.failure_detail : null;
    if (grade.grade_status === 'failed' && !failure) {
      const oldRefilm = String(grade.grade_error || '').match(/^Test ([1-5]) needs a re-film\.$/i);
      const testNumber = oldRefilm ? Number(oldRefilm[1]) : null;
      const test = ASSESSMENT_SKILLS.find(item => item.n === testNumber);
      failure = {
        testNumber,
        testName: test?.name || null,
        stage: null,
        errorMessage: safeAssessmentDiagnostic(grade.grade_error || 'No failure detail was stored.'),
        observerReason: null,
        refilmRequired: Boolean(testNumber),
        reason: testNumber
          ? 'This test was marked for a re-film, but the original reason was not saved. Re-film the test to continue.'
          : 'This grade failed before detailed diagnostics were stored. Your clips are saved; retry grading without re-uploading.',
      };
    }
    if (failure) {
      failure = {
        testNumber: Number(failure.testNumber) || null,
        testName: failure.testName ? safeAssessmentDiagnostic(failure.testName) : null,
        stage: failure.stage ? safeAssessmentDiagnostic(failure.stage) : null,
        errorMessage: safeAssessmentDiagnostic(failure.errorMessage || grade.grade_error || 'No error message was stored.'),
        observerReason: failure.observerReason ? safeAssessmentDiagnostic(failure.observerReason) : null,
        refilmRequired: failure.refilmRequired === true,
        reason: safeAssessmentDiagnostic(failure.reason || grade.grade_error || 'The grade could not be completed.'),
      };
    }
    res.json({
      ok: true,
      grade: {
        standardVersion: grade.standard_version,
        status: grade.grade_status,
        gradeStatus: grade.grade_status,
        testResults: grade.grade_status === 'complete' ? grade.test_results : null,
        overallScore: grade.grade_status === 'complete' ? Number(grade.overall_score) : null,
        overallLevel: grade.grade_status === 'complete' ? grade.overall_level : null,
        scoreSpread: grade.grade_status === 'complete' ? grade.score_spread : null,
        gradeEntitled: grade.grade_entitled,
        planEntitled: grade.plan_entitled,
        sourceAnalysisIds: Array.isArray(grade.source_analysis_ids) ? grade.source_analysis_ids : [],
        failure,
        failedTests: failure ? [failure] : [],
        createdAt: Number(grade.created_at),
      },
    });
  } catch (error) {
    console.error('[BK] assessment-grade fetch error:', error.message);
    res.status(500).json({ ok: false, error: 'Could not load the assessment grade.' });
  }
});

app.post('/api/assessment-grade/retry', auth, async (req, res) => {
  try {
    await maybeStartAssessmentGrade(req.userId, { retryFailed: true });
    res.json({ ok: true });
  } catch (error) {
    console.error(`[BK] assessment-grade retry failed for user ${req.userId}:`, safeAssessmentDiagnostic(error));
    res.status(500).json({ ok: false, error: 'Could not retry the assessment grade.' });
  }
});

app.get('/api/assessment-plan', auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT g.id AS grade_id, g.plan_entitled, g.standard_version, p.plan_data, p.plan_status
       FROM assessment_grades g LEFT JOIN assessment_plans p ON p.grade_id = g.id
       WHERE g.user_id = $1 ORDER BY g.created_at DESC LIMIT 1`,
      [req.userId]
    );
    const row = rows[0];
    if (!row) return res.json({ ok:true, plan:null, planEntitled:false, status:'not_ready' });
    const entitled = row.plan_entitled === true;
    res.json({
      ok:true,
      planEntitled:entitled,
      status:row.plan_status || 'building',
      plan:entitled && row.plan_status === 'complete' ? row.plan_data : null,
      standardVersion:row.standard_version,
    });
  } catch (error) {
    console.error('[BK] assessment-plan fetch error:', error.message);
    res.status(500).json({ ok:false, error:'Could not load the training plan.' });
  }
});

app.get('/api/analyses', auth, async (req, res) => {
  await pool.query(
    `UPDATE analyses SET analysis_status = 'failed', analysis_error = 'Analysis timed out. Please re-film and try again.'
     WHERE user_id = $1 AND assessment_submission = TRUE AND analysis_status = 'pending' AND created_at < $2`,
    [req.userId, Date.now() - (30 * 60 * 1000)]
  );
  const items = await getAnalysesByUser(req.userId);
  const profile = await getProfile(req.userId);
  const user = await findUserById(req.userId);
  const mapped = items.map(item => ({
    id: item.id,
    candidateName: item.candidateName || profile.name || user?.name || "Player",
    videoType: item.videoType || 'training',
    videoUrl: item.video_url,
    publicId: item.public_id,
    skill: item.skill,
    analysis_status: item.analysis_status || 'complete',
    createdAt: item.created_at,
    analysis: item.raw,
    skillFocus: item.skillFocus,
    sessionSummary: item.sessionSummary,
    currentLevel: item.currentLevel,
    sessionSnapshot: item.raw?.sessionSnapshot || {},
    technicalAnalysis: item.technicalAnalysis,
    improvementTips: item.improvementTips,
    trendVsLastSessions: item.raw?.trendVsLastSessions || [],
    nextSessionPlan: item.raw?.nextSessionPlan || [],
    practiceProgression: item.practiceProgression,
    youtubeRecommendations: item.youtubeRecommendations,
  }));
  res.json({ ok: true, items: mapped, analyses: mapped });
});

app.get('/api/analyses/:id', auth, async (req, res) => {
  const item = await getAnalysisById(req.userId, req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: 'Not found' });

  const levelMap = {
    'Beginner': { grade: '4-5', description: 'Beginner' },
    'Intermediate': { grade: '6-7', description: 'Intermediate' },
    'Advanced': { grade: '8-9', description: 'Advanced' }
  };
  const currentLevelObj = levelMap[item.currentLevel] || { grade: '?', description: item.currentLevel };
  const profile = await getProfile(req.userId);
  const user = await findUserById(req.userId);

  res.json({
    ok: true,
    id: item.id,
    candidateName: item.candidateName || profile.name || user?.name || "Player",
    videoType: item.videoType || 'training',
    videoUrl: item.video_url,
    publicId: item.public_id,
    skill: item.skill,
    analysis_status: item.analysis_status || 'complete',
    createdAt: item.created_at,
    analysis: item.raw,
    skillFocus: item.skillFocus,
    sessionSummary: item.sessionSummary,
    currentLevel: currentLevelObj,
    sessionSnapshot: item.raw?.sessionSnapshot || {},
    technicalAnalysis: item.technicalAnalysis,
    improvementTips: item.improvementTips,
    commonMistakesForPosition: item.commonMistakesForPosition,
    practiceProgression: item.practiceProgression,
    trendVsLastSessions: item.raw?.trendVsLastSessions || [],
    nextSessionPlan: item.raw?.nextSessionPlan || [],
    youtubeRecommendations: item.youtubeRecommendations,
  });
});

app.delete('/api/analyses/:id', auth, async (req, res) => {
  const deleted = await deleteAnalysis(req.userId, req.params.id);
  if (!deleted) return res.status(404).json({ ok: false, error: 'Not found' });
  res.json({ ok: true });
});

/* ==================================================================== */
/*                              REMINDERS                                */
/* ==================================================================== */

app.post('/api/reminders', auth, async (req, res) => {
  try {
    const { skill, drill, note, remindAt } = req.body || {};
    const trimSkill = String(skill || '').trim();
    const ts = Number(remindAt);
    if (!trimSkill) return res.status(400).json({ ok: false, error: 'Skill is required' });
    if (!Number.isFinite(ts) || ts <= 0) return res.status(400).json({ ok: false, error: 'Valid reminder date/time is required' });

    const id = uuidv4();
    const now = Date.now();
    await pool.query(
      `INSERT INTO skill_reminders (id, user_id, skill, drill, note, remind_at, completed, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7, $7)`,
      [id, req.userId, trimSkill, String(drill || '').trim() || null, String(note || '').trim() || null, ts, now]
    );
    res.json({
      ok: true,
      reminder: {
        id,
        skill: trimSkill,
        drill: String(drill || '').trim() || null,
        note: String(note || '').trim() || null,
        remindAt: ts,
        completed: false,
      },
    });
  } catch (e) {
    console.error('[BK] create reminder error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to create reminder' });
  }
});

app.get('/api/reminders', auth, async (req, res) => {
  try {
    const status = String(req.query.status || 'upcoming').trim().toLowerCase();
    let where = 'WHERE user_id = $1';
    if (status === 'completed') where += ' AND completed = TRUE';
    else if (status === 'upcoming') where += ' AND completed = FALSE';
    const order = status === 'completed' ? 'ORDER BY remind_at DESC' : 'ORDER BY remind_at ASC';

    const { rows } = await pool.query(
      `SELECT id, skill, drill, note, remind_at, completed, created_at
       FROM skill_reminders
       ${where}
       ${order}
       LIMIT 500`,
      [req.userId]
    );
    res.json({
      ok: true,
      reminders: rows.map(r => ({
        id: r.id,
        skill: r.skill,
        drill: r.drill,
        note: r.note,
        remindAt: Number(r.remind_at) || 0,
        completed: !!r.completed,
        createdAt: Number(r.created_at) || 0,
      })),
    });
  } catch (e) {
    console.error('[BK] list reminders error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to load reminders' });
  }
});

app.patch('/api/reminders/:id', auth, async (req, res) => {
  try {
    const reminderId = String(req.params.id || '').trim();
    if (!reminderId) return res.status(400).json({ ok: false, error: 'Reminder ID required' });
    const { completed, remindAt, note, drill, skill } = req.body || {};

    const updates = [];
    const vals = [];
    let i = 1;
    if (typeof completed === 'boolean') {
      updates.push(`completed = $${i++}`);
      vals.push(completed);
    }
    if (remindAt !== undefined) {
      const ts = Number(remindAt);
      if (!Number.isFinite(ts) || ts <= 0) return res.status(400).json({ ok: false, error: 'Invalid remindAt' });
      updates.push(`remind_at = $${i++}`);
      vals.push(ts);
    }
    if (note !== undefined) {
      updates.push(`note = $${i++}`);
      vals.push(String(note || '').trim() || null);
    }
    if (drill !== undefined) {
      updates.push(`drill = $${i++}`);
      vals.push(String(drill || '').trim() || null);
    }
    if (skill !== undefined) {
      const trimSkill = String(skill || '').trim();
      if (!trimSkill) return res.status(400).json({ ok: false, error: 'Skill cannot be empty' });
      updates.push(`skill = $${i++}`);
      vals.push(trimSkill);
    }
    if (!updates.length) return res.status(400).json({ ok: false, error: 'No updates provided' });
    updates.push(`updated_at = $${i++}`);
    vals.push(Date.now());
    vals.push(reminderId, req.userId);

    const { rows } = await pool.query(
      `UPDATE skill_reminders
       SET ${updates.join(', ')}
       WHERE id = $${i++} AND user_id = $${i}
       RETURNING id, skill, drill, note, remind_at, completed, created_at`,
      vals
    );
    if (!rows[0]) return res.status(404).json({ ok: false, error: 'Reminder not found' });
    const r = rows[0];
    res.json({
      ok: true,
      reminder: {
        id: r.id,
        skill: r.skill,
        drill: r.drill,
        note: r.note,
        remindAt: Number(r.remind_at) || 0,
        completed: !!r.completed,
        createdAt: Number(r.created_at) || 0,
      },
    });
  } catch (e) {
    console.error('[BK] update reminder error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to update reminder' });
  }
});

app.delete('/api/reminders/:id', auth, async (req, res) => {
  try {
    const reminderId = String(req.params.id || '').trim();
    if (!reminderId) return res.status(400).json({ ok: false, error: 'Reminder ID required' });
    const { rowCount } = await pool.query(
      'DELETE FROM skill_reminders WHERE id = $1 AND user_id = $2',
      [reminderId, req.userId]
    );
    if (!rowCount) return res.status(404).json({ ok: false, error: 'Reminder not found' });
    res.json({ ok: true });
  } catch (e) {
    console.error('[BK] delete reminder error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to delete reminder' });
  }
});

app.post('/api/experience-feedback', auth, async (req, res) => {
  try {
    const { rating, flowStep, comment, metadata } = req.body || {};
    const normalizedRating = String(rating || '').trim().toLowerCase();
    const allowedRatings = new Set(['great', 'okay', 'not_good']);
    if (!allowedRatings.has(normalizedRating)) {
      return res.status(400).json({ ok: false, error: 'rating must be one of: great, okay, not_good' });
    }

    const feedbackId = uuidv4();
    const trimFlowStep = String(flowStep || '').trim().slice(0, 80) || null;
    const trimComment = String(comment || '').trim().slice(0, 1200) || null;
    const safeMetadata = metadata && typeof metadata === 'object' ? metadata : {};

    await pool.query(
      `INSERT INTO experience_feedback (id, user_id, rating, flow_step, comment, metadata, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [feedbackId, req.userId, normalizedRating, trimFlowStep, trimComment, JSON.stringify(safeMetadata), Date.now()]
    );

    res.json({ ok: true });
  } catch (e) {
    console.error('[BK] experience-feedback error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to save feedback' });
  }
});

/* ==================================================================== */
/*                     PART 1: TRAINING CLIP ANALYSIS                    */
/* ==================================================================== */

async function runTextAnalysisForTraining({ profile, user, videoUrl, videoData, skill }) {
  if (!genAI || !fileManager) {
    throw new Error('Gemini API key not configured. Please set GEMINI_API_KEY environment variable.');
  }

  const position = profile.position || user?.position || 'player';

  // Calculate player age from dob or stored age
  let playerAge = null;
  const dob = profile.dob || user?.dob;
  if (dob) {
    const birthDate = new Date(dob);
    if (!isNaN(birthDate.getTime())) {
      const today = new Date();
      let age = today.getFullYear() - birthDate.getFullYear();
      const m = today.getMonth() - birthDate.getMonth();
      if (m < 0 || (m === 0 && today.getDate() < birthDate.getDate())) age--;
      if (age > 0 && age < 100) playerAge = age;
    }
  }
  if (!playerAge) playerAge = profile.age || user?.age || null;

  const ageLabel = playerAge ? `${playerAge} years old` : 'unknown age';
  let ageGroup = 'adult';
  if (playerAge) {
    if (playerAge <= 8) ageGroup = 'young child (8 and under)';
    else if (playerAge <= 12) ageGroup = 'youth (9-12)';
    else if (playerAge <= 15) ageGroup = 'teen (13-15)';
    else if (playerAge <= 18) ageGroup = 'older teen (16-18)';
    else ageGroup = 'adult (19+)';
  }

  console.log(`[BK] Uploading video for Gemini analysis... Player age: ${ageLabel}, age group: ${ageGroup}`);
  const file = await uploadVideoToGemini(videoUrl, videoData);

  const prompt = `You are an elite-level soccer / football coach and technical analyst with 20+ years of experience coaching all ages from youth academy to professional. You have deep expertise in biomechanics, freestyle football, technical training, and player development.

PLAYER INFO:
- Position: ${position}
- Age: ${ageLabel}
- Age group: ${ageGroup}
- Requested training focus from player: ${skill || 'not provided'}

===== PRIMARY SKILL DETECTION (CRITICAL) =====
- Choose "skillFocus" from the MOST REPEATED, MOST CENTRAL action in the clip (what the player is actually drilling over and over).
- Do NOT infer skills that are not clearly present. If there are no clear shot attempts, do NOT label shooting.
- Only include a skill in "secondarySkills" if it is clearly observable multiple times (not a one-off touch).
- If the player provided a requested focus, use it as a tie-breaker when the video evidence supports it AND when two similar-looking moves could explain what you see. For example, if the player says "pull-back" and you see a sole-drag move, call it a pull-back — not a V-pull or drag-back — unless the V or direction change is unmistakably clear.
- If the player says "first touch + passing" and the clip shows repeated wall passing/receiving with control errors, skillFocus should be "First Touch / Ball Control" or "Passing & First Touch" — not shooting.
- For shooting to be listed, there must be clear repeated shot attempts toward a target/goal with striking mechanics visible.

===== AGE-APPROPRIATE COACHING (CRITICAL) =====
You MUST tailor ALL feedback, drills, language, and expectations to the player's age group. The same mistake requires completely different coaching for a 10-year-old vs a 16-year-old.

YOUNG CHILD (8 and under):
- Use simple, fun, encouraging language. Think "coach talking to a kid at practice."
- Keep drill instructions very simple — short, visual, game-like activities (e.g., "kick the ball at the cone 10 times" not "work on your instep contact angle").
- Focus on FUN first, then basic coordination. Do not overwhelm with technical detail.
- Celebrate effort and improvement, not perfection. If they can kick the ball, that's progress.
- Avoid complex biomechanics explanations. Say "try to land on your toes" not "adjust your center of gravity."
- Recommend age-appropriate YouTube content (fun soccer challenges, basic skills for kids).

YOUTH (9-12):
- Encouraging but start introducing real technique vocabulary (e.g., "plant foot", "follow through", "laces").
- Drills should be simple but purposeful — wall passes, cone dribbling courses, target shooting.
- Keep explanations clear and practical. One focus point at a time, not five corrections.
- Emphasize building good habits now: "If you learn to lock your ankle now, shooting gets way easier later."
- This age is about repetition and building a foundation — not perfection.
- Be positive but honest. "You're getting better at X, now let's work on Y."

TEEN (13-15):
- More technical and direct coaching language. They can handle detailed breakdowns.
- Introduce biomechanics concepts: hip rotation, weight transfer, body angles.
- Drills should be more structured with reps, progressions, and game-realistic scenarios.
- Push them harder. Point out habits that will hold them back if not fixed now.
- Reference professional players as examples (e.g., "Watch how Messi drops his shoulder before the cut").
- Expect more consistency and hold them to a higher standard than younger players.

OLDER TEEN (16-18):
- Coach them like a competitive player. Be direct, specific, and demanding.
- Full biomechanical breakdowns. Talk about ankle lock angles, striking through the ball, deceleration mechanics.
- Drills should simulate match conditions: pressure, speed, one-touch play, transitions.
- Identify weaknesses bluntly — "Your weak foot is a liability. Here's how to fix it."
- Reference professional-level standards. If they want to play at the next level, tell them what it takes.
- Discuss tactical awareness and decision-making, not just technique.

ADULT (19+):
- Professional-level coaching analysis. Assume they understand soccer terminology.
- Deep biomechanical and tactical breakdowns.
- High-performance drills with match-realistic intensity.
- Focus on marginal gains and fine-tuning rather than basics (unless basics are clearly lacking).
- Be direct and analytical. They want real coaching, not encouragement.

===== HOW TO WATCH THE VIDEO =====
1. Watch the ENTIRE video from start to finish before forming any conclusions.
2. Pay attention to every single touch, movement, and transition.
3. Note the SPECIFIC skills, tricks, and techniques being performed — NAME THEM by their real names.
4. Track which foot (left/right) is being used for each action when visible.
5. Notice body mechanics: ankle lock, knee position, hip rotation, shoulder alignment, center of gravity.
6. Count approximate touches, note the rhythm, and observe consistency across attempts.

===== MULTI-PLAYER FOCUS RULES (CRITICAL) =====
If there are multiple players in the clip, you must identify ONE primary player and focus the analysis on that player only.
- Primary player selection priority:
  1) The player who touches the ball most often
  2) The player performing the key action repeatedly (especially receiving + executing)
  3) The player most central to the drill pattern (not background/support players)
- If one player repeatedly receives passes (ground or air), controls, and returns the ball, that receiving player is usually the primary player.
- Do NOT shift the report back and forth between different players. Keep the full report centered on the primary player.
- You may briefly mention teammates only as context (e.g., "teammate in red serves passes"), but all coaching feedback must be about the primary player.
- If jersey/shirt colors are visible, use them to keep identity consistent (e.g., "player in black receiving passes").
- If you cannot confidently track one player, say that clearly and explain the visibility limitation instead of mixing multiple players in one evaluation.

===== ACCURACY RULES (CRITICAL) =====
- Describe ONLY what you can actually see. Do NOT assume, guess, or hallucinate.
- If the player only uses their feet, do NOT say they used thighs or head.
- If the camera angle makes something unclear, say so explicitly.
- Be honest about what was done well AND what needs work. Do not sugarcoat.

===== UNDERSTAND INTENT vs OUTCOME (VERY IMPORTANT) =====
Do NOT confuse what the player is TRYING to do with what the ball happens to do.
- If a player is passing against a wall and the ball bounces back off the ground, that is NOT a volley. That is a WALL PASS DRILL where the ball happened to bounce. The player is practicing passing and receiving, not volleying.
- A volley is when a player INTENTIONALLY strikes the ball out of the air (e.g., a cross comes in and they hit it before it bounces). If the ball just bounces because of the surface, the wall, or a heavy touch, that is an uncontrolled bounce — NOT an intentional aerial technique.
- If the ball is bouncing and the player is clearly trying to get it under control or keep it on the ground, recognize that as a FIRST TOUCH / CONTROL issue, not as the player choosing to play in the air.
- Always ask yourself: "Is the player CHOOSING to do this, or is this happening because they haven't controlled the ball?" The answer changes the entire analysis.
- Common drill recognition:
  * Passing against a wall = wall pass drill (passing accuracy, first touch, weight of pass)
  * Ball bouncing off wall = natural rebound, not a volley unless player deliberately strikes it mid-air
  * Ball popping up after a touch = heavy/poor first touch, not intentional juggling
  * Player chasing a loose ball = loss of control, not a dribbling move

===== WHAT TO ANALYZE BY ACTIVITY TYPE =====

JUGGLING / FREESTYLE:
- Name every trick you can identify: Around the World (ATW), crossover, Akka, Touzani Around the World (TATW), Hop the World (HTW), neck stall, sole stall, clipper, rainbow flick, sombrero, Maradona, etc.
- Evaluate touch quality: Is the ball staying close? Are touches soft and controlled or hard and bouncy?
- Note which foot is dominant and whether weak foot is used at all.
- Assess rhythm and flow: Are trick transitions smooth or does the player reset to basic juggling between each trick?
- Count longest juggling streak if visible. Note any drops.

SHOOTING:
- Analyze approach angle and run-up (straight, angled, length of run-up).
- Identify striking technique: laces drive, instep curl, outside foot, chip, knuckleball, toe poke, volley, half-volley.
- Evaluate plant foot placement (next to ball, behind, too far away).
- Check body position at contact: leaning back (ball goes high), over the ball (driven shot), hip rotation, follow-through direction.
- Assess power vs accuracy balance. Note where the shot goes (top corner, low, wide, saved, etc.).
- Identify common shooting mistakes: leaning too far back, planting foot too far from ball, looking down at contact, no follow-through, ankle not locked.

DRIBBLING / BALL MASTERY:
- Identify specific moves by their CORRECT names. Reference list below — use the closest matching name. Do NOT substitute a different move name if the actual move is on this list.

  SOLE / PULL MOVES (ball mastery):
  * Pull-back: sole of foot drags ball straight backward
  * V-pull (V-turn): sole pulls ball back then player redirects it diagonally forward — ball path makes a V. NOT the same as a pull-back.
  * L-turn: sole rolls the ball backward (the vertical of the L), then the inside of the foot pushes it 90° to the side (the horizontal of the L) — ball path makes an L shape
  * T-pull: toe or sole pulls the ball back between the feet
  * Sole roll: sole of foot rolls the ball sideways across the body (not backward)
  * Inside hook / outside hook: quick cut using inside or outside of foot to change direction
  * Stop-and-go: player stops the ball dead with the sole then explodes forward
  * Iniesta turn (inside cut): a sharp inside-foot cut/hook while shielding the ball, often done in tight space — associated with Andrés Iniesta. Usually follows a pull-back or L-turn in a combo pattern.
  * "L into Iniesta" = L-turn immediately followed by an inside cut (Iniesta-style), a common combination drill

  CLASSIC DRIBBLING MOVES:
  * Stepovers / scissors (single or double)
  * Cruyff turn: drag-back with the inside of the foot behind the standing leg
  * La Croqueta: lateral push from one foot to the other while defender commits
  * Elastico (flip-flap): outside foot fake then quick inside foot redirect
  * Ronaldo chop: rapid inside-foot chop across the body
  * Maradona spin (360 turn): one foot stops the ball, other drags it in a full rotation
  * Body feint: shoulder drop/dip without touching the ball
  * Drag-back: inside of foot drags ball back to reset or change direction
  * Ball roll: foot rolls ball sideways using the sole
  * Chop: sharp inside-foot cut going against the direction of travel
  * Nutmeg attempt: deliberately pushing ball through defender's legs
  * Step-over into acceleration: any stepover immediately followed by explosive burst

- DISAMBIGUATION RULE: Many moves look similar on camera. Use the player's stated skill as the tiebreaker when two moves are visually similar.
  * Pull-back vs V-pull: if the ball just goes straight back = pull-back. If it goes back THEN angles forward = V-pull.
  * L-turn vs pull-back: L-turn has a 90° sideways push after the pull-back. If you only see the backward component = pull-back only.
  * Cruyff turn vs drag-back: Cruyff passes the ball behind the standing leg. Drag-back stays in front.
  * Do NOT label a move "V-pull" if what you see is a pull-back or L-turn. Use the player's stated skill to resolve ambiguity.

- Evaluate first touch quality: Is it too heavy? Does the ball get away? Is it controlled into space?
- Note close control vs speed: Is the ball glued to their feet? How many touches per distance?
- Assess change of pace and direction. Is there an explosive burst after the move?
- Check head position: Are they looking up (scanning) or always staring at the ball?
- Note bad touches specifically: which foot, what happened, did they lose the ball?

PASSING (including wall pass drills):
- Identify pass types: short pass, through ball, long ball, lofted pass, driven pass, outside-foot pass, backheel, cross, switch of play.
- Evaluate weight of pass (too hard, too soft, just right). Too hard = ball bounces back fast and high off the wall. Too soft = ball doesn't reach the target.
- Check technique: inside foot, laces, outside foot, which foot.
- Assess accuracy and intention vs result.
- WALL PASSING: If the player is passing against a wall and receiving the rebound, analyze the PASS WEIGHT (is the return bouncing or rolling?), the FIRST TOUCH on the rebound (can they control it quickly?), and BODY POSITIONING (are they preparing for the next pass?).
- If the ball keeps bouncing back instead of rolling, the player is hitting the ball too hard or striking too low. That's a pass weight issue, NOT a volley drill.
- Note if the player is working one-touch or two-touch patterns against the wall.

BALL CONTROL / FIRST TOUCH:
- Note receiving technique: inside foot, sole, outside foot, thigh, chest.
- Is the first touch setting them up for the next action or killing their momentum?
- Evaluate control under different scenarios (ground ball, aerial ball, bouncing ball off a wall).
- If the ball is bouncing and the player is trying to bring it down or keep it on the ground, that is a first touch PROBLEM to correct — not a different skill being practiced.
- A good first touch cushions the ball and keeps it close. A bad first touch lets the ball bounce away or pop up.

===== SKILL LEVEL ASSESSMENT =====
- "Beginner": Struggling with basic ball control. Frequent loss of possession. Simple touches only. Inconsistent striking. Cannot perform basic tricks.
- "Intermediate": Solid fundamentals. Can juggle consistently (20+ touches). Performs basic tricks (ATW, sole stalls). Decent shooting technique with room for improvement. Comfortable dribbling at moderate pace. Some weak foot ability.
- "Advanced": Executes complex freestyle tricks cleanly and consistently. Strong both feet. Powerful and accurate shooting with proper technique. Close dribbling control at speed. Smooth transitions between skills. High touch count juggling with trick combos.
- A player performing freestyle tricks (ATW, crossovers, Akkas, etc.) is AT LEAST Intermediate. If done fluidly with combos, they are Advanced.

===== SKILL-SPECIFIC BIOMECHANICS CHECKLIST (CRITICAL) =====
Based on the primary skillFocus detected, you MUST evaluate the following biomechanical checkpoints and score each 1–10. Only include the checkpoints relevant to the skill observed — do NOT invent checkpoints that cannot be observed in the video. If a checkpoint is not visible due to camera angle, set score to null and note "camera angle limited".

SHOOTING checkpoints: plantFootPosition, ankleLock, bodyLeanAtContact, hipRotation, followThroughDirection, approachAngle, headPosition
PASSING / FIRST TOUCH checkpoints: receivingSurface, cushionTechnique, bodyOrientationPreTouch, touchDirection, passWeight, bodyShapeAfterTouch
DRIBBLING checkpoints: touchDistance, headPosition, changeOfPaceExecution, weakFootInvolvement, bodyFeintQuality
JUGGLING / FREESTYLE checkpoints: touchHeightConsistency, rhythmBetweenTricks, weakFootUsage, dropFrequency, trickTransitionFluidity

For each checkpoint provide: { "score": "X/10", "note": "one-line explanation of what you saw" }
If score is null, still provide a "note" explaining the visibility limitation.

===== KEY MOMENTS =====
Identify 2–4 specific moments in the video where the most important technical errors are clearly visible. Be specific about WHEN in the video (e.g., "around 0:08 on the second shot attempt", "during the third wall pass sequence"). For each moment describe:
- What the body position / ball contact looked like at that exact moment
- What direct impact it had on the outcome (ball went high, touch was heavy, lost possession, etc.)
- What the correct action should have looked like instead
These must be grounded in what you actually saw — do NOT fabricate moments.

===== COACHING CUES =====
Provide 2–3 short, memorable cue phrases this player can say to themselves during their next session to self-correct the top errors. These should be simple, physical, and instant — the kind of thing a coach shouts from the sideline. Examples: "lock the ankle", "plant beside the ball", "lean over it", "soft touch, stay close", "eyes up after the pass".

===== COACHING FEEDBACK RULES =====
- For every weakness you identify, provide a SPECIFIC drill or exercise to fix it. Not generic advice — real drills a coach would assign.
- Reference real coaching terminology and biomechanics.
- Improvement tips should be prioritized: fix the biggest technical issue first.
- For "improvementTips": the "tip" field = the observed error (exactly what you saw happen), the "why" field = the biomechanical root cause (which body position or movement caused it), the "how" field = a specific corrective drill with reps, sets, and setup instructions.
- YouTube recommendations should be REAL channels known for soccer coaching/training (e.g., Unisport, Progressive Soccer, 7MLC, Joner 1on1, Tom Byer, Tekkerz Kid, etc.) with specific video topics that address the player's weaknesses.

===== COACH SUMMARY STYLE (CRITICAL) =====
- The "sessionSummary" MUST focus only on the primary player's drill execution.
- Describe what the player is actually doing in the drill (e.g., V-pulls, inside-out touches, wall passes, first touch, pass weight, body shape, rhythm, control distance).
- Do NOT mention or speculate about age, age group, "young player", "teen", "kid", "adult", or any demographic assumptions.
- Do NOT include filler context about non-primary players unless directly relevant to the drill outcome.
- Keep it practical and drill-centered: action observed -> issue -> immediate coaching takeaway.

Respond with ONLY valid JSON (no markdown fences, no backticks). Use this exact schema:
{
  "sessionSummary": "2-3 detailed paragraphs focused strictly on the player's drill actions and execution quality. Name the drill actions performed, where control breaks down, and what technical pattern is happening repeatedly. Do NOT mention age/demographics.",
  "skillFocus": "Primary skill being trained (e.g., Freestyle Juggling, Shooting Technique, Close Dribbling, Passing Accuracy)",
  "secondarySkills": ["skill 1", "skill 2"],
  "currentLevel": "Beginner | Intermediate | Advanced",
  "sessionSnapshot": {
    "levelScore": "numeric score from 0-10",
    "confidence": "High | Medium | Low",
    "quickTiles": [
      { "label": "First Touch", "value": "6.5/10", "note": "short reason" },
      { "label": "Consistency", "value": "7.0/10", "note": "short reason" },
      { "label": "Tempo", "value": "6.8/10", "note": "short reason" }
    ]
  },
  "technicalAnalysis": {
    "footwork": "Detailed analysis of foot technique — which foot is used, ankle lock, touch quality, surface of foot",
    "bodyPosition": "Posture, balance, center of gravity, knee bend, hip alignment during the skill",
    "followThrough": "Completion of movement — follow-through on shots, fluidity of trick execution, finishing touches",
    "consistency": "How repeatable is the technique? Success rate, drop frequency, accuracy across attempts",
    "sessionProgression": "Did the player improve during the video? Did they attempt harder variations? Did fatigue affect quality?"
  },
  "biomechanicalChecklist": {
    "plantFootPosition": { "score": "X/10 or null", "note": "what you saw" },
    "ankleLock": { "score": "X/10 or null", "note": "what you saw" }
  },
  "keyMoments": [
    {
      "timestamp": "~0:08 (second shot attempt)",
      "observation": "exact description of body position or contact at that moment",
      "impact": "what happened as a result",
      "correction": "what should have happened instead"
    }
  ],
  "coachingCues": ["lock the ankle", "plant beside the ball", "lean over it"],
  "improvementTips": [{"priority": 1, "tip": "the observed error — what you saw happen", "why": "biomechanical root cause — which body position caused it", "how": "corrective drill with reps/sets/setup"}],
  "commonMistakesForPosition": [{"mistake": "specific technical error", "observed": true, "correction": "exactly how to fix it with a drill"}],
  "practiceProgression": [{"level": "current", "drill": "drill they should do now"}, {"level": "next", "drill": "drill to progress to once current is mastered"}],
  "trendVsLastSessions": [{"metric": "Passing Accuracy", "trend": "improving | flat | declining", "note": "short explanation"}],
  "nextSessionPlan": [{"block": "Warm-up", "duration": "5 min", "focus": "what to do"}, {"block": "Main Block", "duration": "10 min", "focus": "what to do"}],
  "youtubeRecommendations": [{"title": "specific video topic", "coach": "real YouTube channel name", "why": "how it addresses this player's specific needs"}]
}`;

  console.log('[BK] Sending video to Gemini...');

  const contentParts = [
    { fileData: { mimeType: file.mimeType, fileUri: file.uri } },
    { text: prompt },
  ];

  let result;
  let usedModelName = GEMINI_MODELS[0];
  try {
    const out = await generateGeminiContent(contentParts, 'analyze');
    result = out.result;
    usedModelName = out.modelName;
  } catch (err) {
    if (isGeminiRetryable(err)) {
      throw new Error('Gemini quota/rate limit reached. Please retry shortly, or enable billing in Google AI Studio/Vertex for reliable analysis.');
    }
    throw err;
  }

  const rawContent = result.response.text();
  console.log(`[BK] Gemini (${usedModelName}) response (first 500 chars):`, rawContent.substring(0, 500));

  let data = {};
  try {
    data = JSON.parse(rawContent);
  } catch {
    const m = rawContent.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        data = JSON.parse(m[0]);
      } catch (e) {
        console.error('[BK] Failed to parse extracted JSON');
        throw new Error('Could not analyze video. The AI did not return valid JSON.');
      }
    } else {
      console.error('[BK] No JSON found in response');
      throw new Error('Could not analyze video. The AI response was: ' + rawContent.substring(0, 200));
    }
  }

  console.log(`[BK] Parsed analysis - Skill: ${data.skillFocus || 'N/A'}, Level: ${data.currentLevel || 'N/A'}`);

  return {
    skillFocus: data.skillFocus || 'Training session',
    secondarySkills: Array.isArray(data.secondarySkills) ? data.secondarySkills : [],
    sessionSummary: data.sessionSummary || 'Training analysis complete.',
    currentLevel: data.currentLevel || 'Intermediate',
    sessionSnapshot: data.sessionSnapshot || {},
    technicalAnalysis: data.technicalAnalysis || {},
    biomechanicalChecklist: data.biomechanicalChecklist && typeof data.biomechanicalChecklist === 'object' ? data.biomechanicalChecklist : {},
    keyMoments: Array.isArray(data.keyMoments) ? data.keyMoments : [],
    coachingCues: Array.isArray(data.coachingCues) ? data.coachingCues : [],
    improvementTips: Array.isArray(data.improvementTips) ? data.improvementTips : [],
    commonMistakesForPosition: Array.isArray(data.commonMistakesForPosition) ? data.commonMistakesForPosition : [],
    practiceProgression: Array.isArray(data.practiceProgression) ? data.practiceProgression : [],
    trendVsLastSessions: Array.isArray(data.trendVsLastSessions) ? data.trendVsLastSessions : [],
    nextSessionPlan: Array.isArray(data.nextSessionPlan) ? data.nextSessionPlan : [],
    youtubeRecommendations: Array.isArray(data.youtubeRecommendations) ? data.youtubeRecommendations : [],
    raw: data,
  };
}

/* ==================================================================== */
/*                          SUBSCRIPTION / PAYWALL                      */
/* ==================================================================== */

app.get('/api/subscription-status', auth, async (req, res) => {
  const currentUser = await findUserById(req.userId);
  const analysisCount = await getAnalysisCount(req.userId);
  const subStatus = currentUser?.subscription_status || 'free';
  const isAdmin = ADMIN_EMAILS.includes(currentUser?.email?.toLowerCase());
  const canAnalyze = isAdmin || analysisCount < FREE_ANALYSIS_LIMIT || subStatus === 'active';

  res.json({
    ok: true,
    plan: isAdmin ? 'admin' : (subStatus === 'active' ? 'pro' : 'free'),
    analysisCount,
    limit: FREE_ANALYSIS_LIMIT,
    remaining: (isAdmin || subStatus === 'active') ? 'unlimited' : Math.max(0, FREE_ANALYSIS_LIMIT - analysisCount),
    canAnalyze,
  });
});

app.get('/api/admin/stats', auth, async (req, res) => {
  try {
    const currentUser = await findUserById(req.userId);
    const isAdmin = ADMIN_EMAILS.includes(currentUser?.email?.toLowerCase());
    if (!isAdmin) {
      return res.status(403).json({ ok: false, error: 'Admin access required' });
    }

    const now = Date.now();
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const monthAgo = now - 30 * 24 * 60 * 60 * 1000;

    const [usersCountRes, analysesCountRes, clipsCountRes, activeSubsRes, activeAnalyzersRes] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM users'),
      pool.query('SELECT COUNT(*)::int AS count FROM analyses'),
      pool.query('SELECT COUNT(*)::int AS count FROM clips'),
      pool.query("SELECT COUNT(*)::int AS count FROM users WHERE subscription_status = 'active'"),
      pool.query('SELECT COUNT(DISTINCT user_id)::int AS count FROM analyses WHERE user_id IS NOT NULL'),
    ]);

    const totalUsers = parseInt(usersCountRes.rows?.[0]?.count || 0, 10);
    const totalAnalyses = parseInt(analysesCountRes.rows?.[0]?.count || 0, 10);
    const totalClips = parseInt(clipsCountRes.rows?.[0]?.count || 0, 10);
    const activeSubscriptions = parseInt(activeSubsRes.rows?.[0]?.count || 0, 10);
    const activeAnalyzers = parseInt(activeAnalyzersRes.rows?.[0]?.count || 0, 10);

    let topSkillFocuses = [];
    const [topSkillsRes, latestAnalysisRes, analysesLast7dRes, analysesLast30dRes, dailyAnalysesRes] = await Promise.all([
      pool.query(
        `SELECT skill_focus, COUNT(*)::int AS count
         FROM analyses
         WHERE skill_focus IS NOT NULL AND TRIM(skill_focus) <> ''
         GROUP BY skill_focus
         ORDER BY count DESC
         LIMIT 5`
      ),
      pool.query(
        `WITH analyses_norm AS (
           SELECT CASE
             WHEN created_at IS NULL THEN NULL
             WHEN created_at::text ~ '^[0-9]{13,}$' THEN (created_at::text)::bigint
             WHEN created_at::text ~ '^[0-9]{10}$' THEN ((created_at::text)::bigint * 1000)
             ELSE (EXTRACT(EPOCH FROM (created_at::text)::timestamptz) * 1000)::bigint
           END AS created_ms
           FROM analyses
         )
         SELECT MAX(created_ms)::bigint AS latest FROM analyses_norm`
      ),
      pool.query(
        `WITH analyses_norm AS (
           SELECT CASE
             WHEN created_at IS NULL THEN NULL
             WHEN created_at::text ~ '^[0-9]{13,}$' THEN (created_at::text)::bigint
             WHEN created_at::text ~ '^[0-9]{10}$' THEN ((created_at::text)::bigint * 1000)
             ELSE (EXTRACT(EPOCH FROM (created_at::text)::timestamptz) * 1000)::bigint
           END AS created_ms
           FROM analyses
         )
         SELECT COUNT(*)::int AS count FROM analyses_norm WHERE created_ms >= $1`,
        [weekAgo]
      ),
      pool.query(
        `WITH analyses_norm AS (
           SELECT CASE
             WHEN created_at IS NULL THEN NULL
             WHEN created_at::text ~ '^[0-9]{13,}$' THEN (created_at::text)::bigint
             WHEN created_at::text ~ '^[0-9]{10}$' THEN ((created_at::text)::bigint * 1000)
             ELSE (EXTRACT(EPOCH FROM (created_at::text)::timestamptz) * 1000)::bigint
           END AS created_ms
           FROM analyses
         )
         SELECT COUNT(*)::int AS count FROM analyses_norm WHERE created_ms >= $1`,
        [monthAgo]
      ),
      pool.query(
        `WITH days AS (
           SELECT generate_series((CURRENT_DATE - INTERVAL '29 day')::date, CURRENT_DATE::date, INTERVAL '1 day')::date AS day
         ),
         analyses_norm AS (
           SELECT
             id,
             CASE
               WHEN created_at IS NULL THEN NULL
               WHEN created_at::text ~ '^[0-9]{13,}$' THEN (created_at::text)::bigint
               WHEN created_at::text ~ '^[0-9]{10}$' THEN ((created_at::text)::bigint * 1000)
               ELSE (EXTRACT(EPOCH FROM (created_at::text)::timestamptz) * 1000)::bigint
             END AS created_ms
           FROM analyses
         )
         SELECT
           to_char(days.day, 'MM/DD') AS label,
           COALESCE(COUNT(a.id), 0)::int AS value
         FROM days
         LEFT JOIN analyses_norm a
           ON a.created_ms >= (EXTRACT(EPOCH FROM days.day) * 1000)::bigint
          AND a.created_ms < (EXTRACT(EPOCH FROM (days.day + INTERVAL '1 day')) * 1000)::bigint
         GROUP BY days.day
         ORDER BY days.day`
      )
    ]);

    topSkillFocuses = (topSkillsRes.rows || []).map(r => ({ skill: r.skill_focus, count: r.count }));

    const latestAnalysisAt = Number(latestAnalysisRes.rows?.[0]?.latest || 0) || null;
    const analysesLast7d = parseInt(analysesLast7dRes.rows?.[0]?.count || 0, 10);
    const analysesLast30d = parseInt(analysesLast30dRes.rows?.[0]?.count || 0, 10);
    const dailyAnalyses = (dailyAnalysesRes.rows || []).map(r => ({ label: r.label, value: Number(r.value) || 0 }));
    const weeklyBreakdown = dailyAnalyses.slice(-7);

    const freeUsers = Math.max(0, totalUsers - activeSubscriptions);
    const proConversionRate = totalUsers > 0
      ? Number(((activeSubscriptions / totalUsers) * 100).toFixed(1))
      : 0;
    const activeAnalyzerRate = totalUsers > 0
      ? Number(((activeAnalyzers / totalUsers) * 100).toFixed(1))
      : 0;

    return res.json({
      ok: true,
      stats: {
        totalUsers,
        totalAnalyses,
        totalClips,
        analysesLast7d,
        analysesLast30d,
        activeSubscriptions,
        freeUsers,
        proConversionRate,
        activeAnalyzers,
        activeAnalyzerRate,
        topSkillFocuses,
        latestAnalysisAt,
        dailyAnalyses,
        weeklyBreakdown,
        funnel: {
          signedUpUsers: totalUsers,
          activeAnalyzers,
          proSubscribers: activeSubscriptions,
        },
      },
    });
  } catch (e) {
    console.error('[BK] admin stats error:', e.message);
    return res.status(500).json({ ok: false, error: 'Failed to load admin stats' });
  }
});

app.get('/api/admin/experience-feedback', auth, async (req, res) => {
  try {
    const currentUser = await findUserById(req.userId);
    const isAdmin = ADMIN_EMAILS.includes(currentUser?.email?.toLowerCase());
    if (!isAdmin) {
      return res.status(403).json({ ok: false, error: 'Admin access required' });
    }

    // Defensive read path: if schema drift exists in production, return an empty list
    // instead of failing the admin page. This does NOT modify or delete any user data.
    const tableCheck = await pool.query(`SELECT to_regclass('public.experience_feedback') AS tbl`);
    if (!tableCheck?.rows?.[0]?.tbl) {
      return res.json({ ok: true, items: [] });
    }

    let rows = [];
    try {
      const out = await pool.query(
        `SELECT
           ef.id,
           ef.rating,
           ef.flow_step,
           ef.comment,
           ef.metadata,
           ef.created_at,
           u.id AS user_id,
           u.name AS user_name,
           u.email AS user_email
         FROM experience_feedback ef
         LEFT JOIN users u ON u.id = ef.user_id
         ORDER BY ef.created_at DESC
         LIMIT 500`
      );
      rows = out.rows || [];
    } catch (joinErr) {
      console.error('[BK] admin experience-feedback join fallback:', joinErr.message);
      const out = await pool.query(
        `SELECT
           ef.id,
           ef.rating,
           ef.flow_step,
           ef.comment,
           ef.metadata,
           ef.created_at,
           ef.user_id
         FROM experience_feedback ef
         ORDER BY ef.created_at DESC
         LIMIT 500`
      );
      rows = (out.rows || []).map((r) => ({
        ...r,
        user_name: 'Unknown',
        user_email: 'Unknown',
      }));
    }

    return res.json({
      ok: true,
      items: rows.map((r) => ({
        id: r.id,
        rating: r.rating,
        flowStep: r.flow_step || null,
        comment: r.comment || null,
        metadata: (r.metadata && typeof r.metadata === 'object') ? r.metadata : {},
        createdAt: Number(r.created_at) || 0,
        user: {
          id: r.user_id,
          name: r.user_name || 'Unknown',
          email: r.user_email || 'Unknown',
        },
      })),
    });
  } catch (e) {
    console.error('[BK] admin experience-feedback error:', e.message);
    return res.status(500).json({ ok: false, error: 'Failed to load experience feedback' });
  }
});

app.post('/api/create-checkout-session', auth, async (req, res) => {
  if (!stripe) {
    return res.status(400).json({ ok: false, error: 'Stripe not configured' });
  }
  try {
    const currentUser = await findUserById(req.userId);
    const appUrl = `${req.protocol}://${req.get('host')}`;

    let priceId = STRIPE_PRICE_ID;

    if (!priceId) {
      const prices = await stripe.prices.list({ lookup_keys: [STRIPE_LOOKUP_KEY], limit: 1 });
      if (prices.data.length) {
        priceId = prices.data[0].id;
      } else {
        // Fallback: find first active recurring price
        const allPrices = await stripe.prices.list({ active: true, type: 'recurring', limit: 10 });
        if (allPrices.data.length) {
          priceId = allPrices.data[0].id;
          console.log(`[BK] Lookup key "${STRIPE_LOOKUP_KEY}" not found — using fallback price ${priceId}`);
        }
      }
    }

    if (!priceId) {
      return res.status(400).json({ ok: false, error: 'No subscription price configured in Stripe. Set STRIPE_PRICE_ID env var.' });
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: { userId: req.userId },
      customer_email: currentUser?.email,
      success_url: `${appUrl}?session_id={CHECKOUT_SESSION_ID}&upgrade=success#/analyze`,
      cancel_url: `${appUrl}?upgrade=cancelled#/analyze`,
    });

    res.json({ ok: true, url: session.url });
  } catch (e) {
    console.error('[BK] Stripe checkout error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to create checkout session' });
  }
});

app.post('/api/manage-subscription', auth, async (req, res) => {
  if (!stripe) {
    return res.status(400).json({ ok: false, error: 'Stripe not configured' });
  }
  try {
    const currentUser = await findUserById(req.userId);
    if (!currentUser?.stripe_customer_id) {
      return res.status(400).json({ ok: false, error: 'No active subscription' });
    }
    const appUrl = `${req.protocol}://${req.get('host')}`;
    const session = await stripe.billingPortal.sessions.create({
      customer: currentUser.stripe_customer_id,
      return_url: `${appUrl}#/account`,
    });
    res.json({ ok: true, url: session.url });
  } catch (e) {
    console.error('[BK] Stripe portal error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to open billing portal' });
  }
});

app.post('/api/verify-checkout', auth, async (req, res) => {
  if (!stripe) {
    return res.status(400).json({ ok: false, error: 'Stripe not configured' });
  }
  try {
    const { sessionId } = req.body || {};
    if (!sessionId) return res.status(400).json({ ok: false, error: 'sessionId required' });

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (!session || session.payment_status !== 'paid') {
      return res.json({ ok: true, activated: false, reason: 'Payment not completed' });
    }

    const metaUserId = session.metadata?.userId;
    if (metaUserId !== req.userId) {
      return res.status(403).json({ ok: false, error: 'Session does not belong to this user' });
    }

    const customerId = session.customer;
    await pool.query(
      'UPDATE users SET subscription_status = $1, stripe_customer_id = $2 WHERE id = $3',
      ['active', customerId, req.userId]
    );
    console.log(`[BK] verify-checkout activated subscription for user ${req.userId}`);
    res.json({ ok: true, activated: true });
  } catch (e) {
    console.error('[BK] verify-checkout error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to verify checkout session' });
  }
});

/* ==================================================================== */
/*                     TRAINING ANALYSIS                                */
/* ==================================================================== */

app.post('/api/analyze', auth, async (req, res) => {
  try {
    const assessmentSubmission = req.body?.assessmentSubmission === true;
    const currentUser = await findUserById(req.userId);
    const analysisCount = await getAnalysisCount(req.userId);
    const subStatus = currentUser?.subscription_status || 'free';
    const isAdmin = ADMIN_EMAILS.includes(currentUser?.email?.toLowerCase());

    if (!assessmentSubmission && !isAdmin && analysisCount >= FREE_ANALYSIS_LIMIT && subStatus !== 'active') {
      return res.status(403).json({
        ok: false,
        error: 'limit_reached',
        analysisCount,
        limit: FREE_ANALYSIS_LIMIT,
        message: `You've used your ${FREE_ANALYSIS_LIMIT} free analyses. Upgrade to Ball Knowledge Pro for unlimited analysis.`
      });
    }

    const {
      height, heightFeet, heightInches,
      weight, foot, position,
      videoUrl, publicId,
      videoData,
      skill,
      candidateInfo,
    } = req.body || {};

    const requestedFocus = String(
      skill || candidateInfo?.focus || candidateInfo?.skill || ''
    ).trim() || null;

    console.log(`[BK] Analyze request - videoUrl: ${videoUrl ? 'present' : 'none'}, videoData: ${videoData ? 'present' : 'none'}, requestedFocus: ${requestedFocus || 'none'}`);

    if (!videoUrl && !videoData) {
      return res.status(400).json({ ok: false, error: 'Upload a training clip before analyzing.' });
    }

    await upsertProfile(req.userId, { height, heightFeet, heightInches, weight, foot, position, skill: requestedFocus });

    const profile = await getProfile(req.userId);
    const user = currentUser || {};
    const input = {
      currentUser: user,
      profile,
      videoUrl,
      videoData,
      publicId,
      requestedFocus,
      assessmentSubmission,
    };

    if (assessmentSubmission) {
      input.id = uuidv4();
      input.createdAt = Date.now();
      const pendingItem = {
        id: input.id,
        candidateName: profile.name?.trim() || user?.name?.trim() || 'Player',
        videoType: 'training',
        skillFocus: requestedFocus || profile.skill || 'Training session',
        secondarySkills: [],
        sessionSummary: null,
        currentLevel: null,
        technicalAnalysis: {},
        improvementTips: [],
        commonMistakesForPosition: [],
        practiceProgression: [],
        youtubeRecommendations: [],
        video_url: videoUrl,
        public_id: publicId || null,
        skill: requestedFocus || profile.skill || null,
        assessmentSubmission: true,
        analysisStatus: 'pending',
        analysisError: null,
        raw: {},
        created_at: input.createdAt,
      };
      await insertAnalysis(req.userId, pendingItem);
      res.status(202).json({ ok: true, id: input.id, analysis_status: 'pending' });
      setImmediate(() => { void completeAssessmentAnalysis(req.userId, input); });
      return;
    }

    const item = await buildTrainingAnalysisItem(input);
    await insertAnalysis(req.userId, item);

    console.log(`[BK] Analysis complete for user ${req.userId} - Skill: ${item.skillFocus}, Level: ${item.currentLevel}`);

    const levelMap = {
      'Beginner': { grade: '4-5', description: item.currentLevel },
      'Intermediate': { grade: '6-7', description: item.currentLevel },
      'Advanced': { grade: '8-9', description: item.currentLevel }
    };
    const currentLevelObj = levelMap[item.currentLevel] || { grade: '?', description: item.currentLevel };

    res.json({
      ok: true,
      id: item.id,
      videoType: 'training',
      videoUrl: item.video_url,
      publicId: item.public_id,
      skill: item.skill,
      createdAt: item.created_at,
      summary: item.sessionSummary,
      analysis: item.raw,
      skillFocus: item.skillFocus,
      secondarySkills: item.secondarySkills,
      sessionSummary: item.sessionSummary,
      currentLevel: currentLevelObj,
      sessionSnapshot: item.sessionSnapshot || {},
      technicalAnalysis: item.technicalAnalysis,
      improvementTips: item.improvementTips,
      commonMistakesForPosition: item.commonMistakesForPosition,
      practiceProgression: item.practiceProgression,
      trendVsLastSessions: item.trendVsLastSessions || [],
      nextSessionPlan: item.nextSessionPlan || [],
      youtubeRecommendations: item.youtubeRecommendations,
    });
  } catch (e) {
    console.error('[BK] Analysis error:', e);
    console.error('[BK] Stack trace:', e.stack);
    res.status(500).json({
      ok: false,
      error: e.message || 'Analysis failed on the server. Try again with a shorter clip or try re-uploading.',
      detail: e.message || String(e),
    });
  }
});

app.post("/api/feedback", async (req, res) => {
  try {
    const { playerContext, clipsNotes } = req.body;

    if (!playerContext || !clipsNotes) {
      return res.status(400).json({ ok: false, error: "Missing playerContext or clipsNotes" });
    }

    if (!genAI) {
      return res.status(400).json({ ok: false, error: "Gemini API key not configured" });
    }

    const prompt = `You are a professional soccer coach and performance analyst. Output ONLY valid JSON, no markdown, no extra text.

PLAYER CONTEXT:
${JSON.stringify(playerContext, null, 2)}

CLIP NOTES (timestamps + observations):
${JSON.stringify(clipsNotes, null, 2)}

Return VALID JSON ONLY with this structure:
{
  "strengths": [],
  "improvements": [],
  "coachingCues": [],
  "drills": [{ "name": "", "setup": "", "reps": "", "coachingPoints": [] }],
  "twoWeekPlan": [{ "day": "", "focus": "", "drills": [] }]
}`;

    const { result } = await generateGeminiContent(prompt, 'feedback');
    const raw = result.response.text();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) {
        try { parsed = JSON.parse(m[0]); } catch { parsed = { raw }; }
      } else {
        parsed = { raw };
      }
    }
    return res.json({ ok: true, report: parsed });

  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* ==================================================================== */
/*                     PLAYER REPORT / TRENDS                           */
/* ==================================================================== */

app.get('/api/player-report', auth, async (req, res) => {
  try {
    const userId = req.userId;

    const { rows: statsRows } = await pool.query(
      'SELECT * FROM player_stats WHERE user_id = $1', [userId]
    );
    const stats = statsRows[0] || null;

    const { rows: analysisRows } = await pool.query(
      `SELECT id, skill_focus, secondary_skills, current_level, session_summary, created_at, raw
       FROM analyses WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [userId]
    );

    const now = new Date();
    const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    let skillFrequency  = stats?.skill_frequency  || {};
    let skillLevels     = stats?.skill_levels      || {};
    let skillLastSeen   = stats?.skill_last_seen   || {};
    let monthlyActivity = stats?.monthly_activity  || {};
    let totalAnalyses   = stats?.total_analyses    || 0;
    let lastAnalysisAt  = stats?.last_analysis_at  || null;

    // Fallback: derive from raw analyses rows for users who had analyses before player_stats existed
    if (!stats && analysisRows.length > 0) {
      for (const row of analysisRows) {
        const ts = toMs(row.created_at);
        const primarySkill = row.skill_focus || null;
        const secondary = Array.isArray(row.secondary_skills) ? row.secondary_skills : [];
        const allSkills = primarySkill ? [primarySkill, ...secondary] : secondary;
        const level = row.current_level || null;
        const d = new Date(ts);
        const mk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

        for (const sk of allSkills) { if (sk) skillFrequency[sk] = (skillFrequency[sk] || 0) + 1; }
        if (primarySkill && level) skillLevels[primarySkill] = level;
        if (primarySkill && (!skillLastSeen[primarySkill] || ts > skillLastSeen[primarySkill])) {
          skillLastSeen[primarySkill] = ts;
        }
        if (!monthlyActivity[mk]) monthlyActivity[mk] = { sessions: 0, skills: [] };
        monthlyActivity[mk].sessions += 1;
        if (primarySkill && !monthlyActivity[mk].skills.includes(primarySkill)) {
          monthlyActivity[mk].skills.push(primarySkill);
        }
        totalAnalyses++;
        if (!lastAnalysisAt || ts > lastAnalysisAt) lastAnalysisAt = ts;
      }
    }

    const topSkills = Object.entries(skillFrequency)
      .sort((a, b) => b[1] - a[1])
      .map(([skill, count]) => ({
        skill, count,
        level: skillLevels[skill] || null,
        lastSeen: skillLastSeen[skill] || null,
      }));

    const currentMonthData = monthlyActivity[currentMonthKey] || { sessions: 0, skills: [] };

    const monthlyHistory = Object.entries(monthlyActivity)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(-12)
      .map(([month, data]) => ({ month, sessions: data.sessions, skills: data.skills }));

    const recentSessions = analysisRows.slice(0, 5).map(r => ({
      id: r.id,
      skillFocus: r.skill_focus,
      currentLevel: r.current_level,
      sessionSummary: r.session_summary
        ? r.session_summary.slice(0, 200) + (r.session_summary.length > 200 ? '...' : '')
        : null,
      createdAt: toMs(r.created_at),
    }));

    res.json({
      ok: true,
      report: {
        totalAnalyses,
        lastAnalysisAt,
        topSkills,
        currentMonth: {
          month: currentMonthKey,
          sessions: currentMonthData.sessions,
          skillsTrained: currentMonthData.skills,
        },
        monthlyHistory,
        recentSessions,
        skillFrequency,
        skillLevels,
        skillLastSeen,
      },
    });
  } catch (e) {
    console.error('[BK] player-report error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to load player report' });
  }
});

app.get('/api/progress', auth, async (req, res) => {
  try {
    const userId = req.userId;
    const skillFilter = String(req.query.skill || '').trim().toLowerCase();
    const range = String(req.query.range || '90').trim().toLowerCase();

    const { rows } = await pool.query(
      `SELECT id, skill_focus, current_level, session_summary, created_at, raw
       FROM analyses
       WHERE user_id = $1
       ORDER BY created_at ASC
       LIMIT 2000`,
      [userId]
    );

    const levelFallback = (level) => {
      const l = String(level || '').toLowerCase();
      if (l.includes('advanced')) return 8.8;
      if (l.includes('beginner')) return 5.2;
      return 6.8;
    };

    const parseSnapshotScore = (raw, fallback) => {
      const candidate = raw?.sessionSnapshot?.levelScore;
      if (candidate === null || candidate === undefined) return fallback;
      const text = String(candidate).trim();
      if (!text) return fallback;
      if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(text)) return fallback;
      const clean = text.endsWith('/10') ? text.replace('/10', '').trim() : text;
      const n = Number(clean);
      if (!Number.isFinite(n)) return fallback;
      return Math.max(0, Math.min(10, n));
    };

    const now = Date.now();
    const rangeDays = range === 'all' ? null : Math.max(1, Number(range) || 90);
    const since = rangeDays ? (now - (rangeDays * 24 * 60 * 60 * 1000)) : null;

    const allSkillsSet = new Set();
    const points = [];
    for (const r of rows) {
      const ts = toMs(r.created_at);
      const skill = String(r.skill_focus || 'General').trim();
      const skillLower = skill.toLowerCase();
      allSkillsSet.add(skill);

      if (since && ts < since) continue;
      if (skillFilter && skillLower !== skillFilter) continue;

      const fallback = levelFallback(r.current_level);
      const score = parseSnapshotScore(r.raw, fallback);
      points.push({
        id: r.id,
        ts,
        label: new Date(ts).toLocaleDateString(),
        skill,
        level: r.current_level || 'Intermediate',
        score: Number(score.toFixed(1)),
        summary: r.session_summary
          ? r.session_summary.slice(0, 160) + (r.session_summary.length > 160 ? '...' : '')
          : '',
      });
    }

    const sessions = points.length;
    const firstScore = sessions ? points[0].score : null;
    const lastScore = sessions ? points[sessions - 1].score : null;
    const delta = (firstScore !== null && lastScore !== null)
      ? Number((lastScore - firstScore).toFixed(1))
      : null;
    const avgScore = sessions
      ? Number((points.reduce((sum, p) => sum + p.score, 0) / sessions).toFixed(1))
      : null;

    res.json({
      ok: true,
      progress: {
        skill: skillFilter || 'all',
        range,
        skills: Array.from(allSkillsSet).sort(),
        sessions,
        firstScore,
        lastScore,
        delta,
        avgScore,
        points,
      },
    });
  } catch (e) {
    console.error('[BK] progress error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to load progress' });
  }
});

app.post('/api/player-report/email', auth, async (req, res) => {
  try {
    if (!resend) return res.status(400).json({ ok: false, error: 'Email service not configured' });

    const userId = req.userId;
    const user = await findUserById(userId);
    const profile = await getProfile(userId);
    if (!user) return res.status(404).json({ ok: false, error: 'User not found' });

    const playerName  = profile?.name || user.name || 'Player';
    const playerEmail = user.email;

    const { rows: statsRows } = await pool.query(
      'SELECT * FROM player_stats WHERE user_id = $1', [userId]
    );
    const stats = statsRows[0] || null;

    const { rows: analysisRows } = await pool.query(
      `SELECT id, skill_focus, secondary_skills, current_level, session_summary, created_at, raw
       FROM analyses WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [userId]
    );

    let skillFrequency  = stats?.skill_frequency  || {};
    let skillLevels     = stats?.skill_levels      || {};
    let monthlyActivity = stats?.monthly_activity  || {};
    let totalAnalyses   = stats?.total_analyses    || 0;

    if (!stats && analysisRows.length > 0) {
      for (const row of analysisRows) {
        const ts = toMs(row.created_at);
        const primarySkill = row.skill_focus || null;
        const secondary = Array.isArray(row.secondary_skills) ? row.secondary_skills : [];
        const allSkills = primarySkill ? [primarySkill, ...secondary] : secondary;
        const level = row.current_level || null;
        const d = new Date(ts);
        const mk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

        for (const sk of allSkills) { if (sk) skillFrequency[sk] = (skillFrequency[sk] || 0) + 1; }
        if (primarySkill && level) skillLevels[primarySkill] = level;
        if (!monthlyActivity[mk]) monthlyActivity[mk] = { sessions: 0, skills: [] };
        monthlyActivity[mk].sessions += 1;
        if (primarySkill && !monthlyActivity[mk].skills.includes(primarySkill)) {
          monthlyActivity[mk].skills.push(primarySkill);
        }
        totalAnalyses++;
      }
    }

    const now = new Date();
    const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const reportMonthLabel = `${monthNames[now.getMonth()]} ${now.getFullYear()}`;

    const currentMonthData = monthlyActivity[currentMonthKey] || { sessions: 0, skills: [] };

    const topSkills = Object.entries(skillFrequency)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([skill, count]) => ({ skill, count, level: skillLevels[skill] || 'N/A' }));

    const latestAnalysis = analysisRows[0] || null;
    const latestRaw = (latestAnalysis && latestAnalysis.raw && typeof latestAnalysis.raw === 'object') ? latestAnalysis.raw : {};
    const latestSummary = latestAnalysis?.session_summary || 'Keep stacking quality reps - your consistency improves session by session.';

    const priorityFixes = Array.isArray(latestRaw.improvementTips) ? latestRaw.improvementTips.slice(0, 3) : [];
    const priorityRowsHtml = priorityFixes.length
      ? priorityFixes.map((tip) => `
          <tr style="border-bottom:2px solid #141414">
            <td style="padding:10px 12px;background-color:#ffdc58;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:11px;font-weight:700;text-transform:uppercase">${tip.priority || '-'}</td>
            <td style="padding:10px 12px;color:#141414">${tip.tip || '-'}</td>
            <td style="padding:10px 12px;color:#5c5546">${tip.why || '-'}</td>
            <td style="padding:10px 12px;color:#2563eb">${tip.how || '-'}</td>
          </tr>`).join('')
      : `<tr><td colspan="4" style="padding:14px;color:#5c5546;text-align:center">No priority fixes yet. Upload your next session to unlock this.</td></tr>`;

    const trendItems = Array.isArray(latestRaw.trendVsLastSessions) ? latestRaw.trendVsLastSessions.slice(0, 3) : [];
    const trendRowsHtml = trendItems.length
      ? trendItems.map((t) => {
          const tr = String(t.trend || 'flat').toLowerCase();
          const icon = tr.includes('improv') ? '▲' : (tr.includes('declin') ? '▼' : '►');
          const color = tr.includes('improv') ? '#6bcb77' : (tr.includes('declin') ? '#ff6b9d' : '#4d96ff');
          return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:8px;background-color:#ffffff;border:2px solid #141414">
            <tr><td style="padding:10px 12px">
              <div style="color:#141414;font-weight:700;font-size:14px">${t.metric || 'Metric'}</div>
              <div style="color:#5c5546;font-size:12px;margin-top:4px">${t.note || ''}</div>
            </td><td align="right" style="padding:10px 12px;color:${color};font-family:'Space Mono',ui-monospace,monospace;font-weight:700;font-size:12px;text-transform:uppercase;white-space:nowrap">${icon} ${t.trend || 'flat'}</td></tr>
          </table>`;
        }).join('')
      : `<div style="color:#5c5546;font-size:13px">Trend data appears after multiple analyzed sessions.</div>`;

    const nextSessionPlan = Array.isArray(latestRaw.nextSessionPlan) ? latestRaw.nextSessionPlan.slice(0, 3) : [];
    const nextPlanHtml = nextSessionPlan.length
      ? nextSessionPlan.map((s) => `
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:8px;background-color:#ffffff;border:2px solid #141414">
            <tr><td valign="top" style="width:130px;padding:10px 12px;border-right:2px solid #141414">
              <div style="color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-weight:700;font-size:12px;text-transform:uppercase">${s.block || 'Block'}</div>
              <div style="color:#5c5546;font-size:12px;margin-top:4px">${s.duration || ''}</div>
            </td><td valign="top" style="padding:10px 12px;color:#141414;font-size:13px;line-height:1.5">${s.focus || s.drill || 'Training focus'}</td></tr>
          </table>`).join('')
      : `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:2px solid #141414">
          <tr><td style="padding:10px 12px;border-bottom:2px solid #141414;color:#141414"><strong>Warm-up (5 min):</strong> ball mastery + mobility</td></tr>
          <tr><td style="padding:10px 12px;border-bottom:2px solid #141414;color:#141414"><strong>Main block (12 min):</strong> repeat your top priority correction drill</td></tr>
          <tr><td style="padding:10px 12px;color:#141414"><strong>Finisher (5 min):</strong> quality reps under pressure</td></tr>
        </table>`;

    const recommendedVideos = Array.isArray(latestRaw.youtubeRecommendations) ? latestRaw.youtubeRecommendations.slice(0, 3) : [];
    const videoRowsHtml = recommendedVideos.length
      ? recommendedVideos.map((y) => `
          <a href="https://www.youtube.com/results?search_query=${encodeURIComponent(y.title || 'soccer training')}" style="display:block;text-decoration:none;background-color:#ffffff;color:#141414;border:2px solid #141414;padding:10px 12px;margin-top:8px">
            <div style="color:#4d96ff;font-weight:700;font-size:14px">▶ ${y.title || 'Soccer training video'}</div>
            <div style="color:#5c5546;font-size:12px;margin-top:4px">Channel: ${y.coach || 'Recommended Coach'}</div>
            <div style="color:#141414;font-size:12px;margin-top:4px;line-height:1.5">${y.why || 'Matches your current focus and should improve execution quality.'}</div>
          </a>`).join('')
      : `<div style="color:#5c5546;font-size:13px">Upload your next session to unlock targeted video recommendations.</div>`;

    const skillRowsHtml = topSkills.length > 0
      ? topSkills.map((s, i) => `
          <tr style="border-bottom:1px solid #141414">
            <td style="padding:12px 16px;color:#141414;font-size:15px">${i + 1}. ${s.skill}</td>
            <td style="padding:12px 16px;text-align:center">
              <span style="background-color:#ffdc58;color:#141414;border:2px solid #141414;padding:3px 10px;font-family:'Space Mono',ui-monospace,monospace;font-size:11px;font-weight:700">${s.count} session${s.count !== 1 ? 's' : ''}</span>
            </td>
            <td style="padding:12px 16px;text-align:center">
              <span style="color:${s.level === 'Advanced' ? '#ffdc58' : s.level === 'Intermediate' ? '#4d96ff' : '#ffdc58'};font-size:13px;font-weight:600">${s.level}</span>
            </td>
          </tr>`).join('')
      : `<tr><td colspan="3" style="padding:16px;color:#5c5546;text-align:center">No sessions recorded yet.</td></tr>`;

    const last3Months = Object.entries(monthlyActivity)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(-3);

    const monthRowsHtml = last3Months.map(([mk, data]) => {
      const [yr, mo] = mk.split('-');
      const label = `${monthNames[parseInt(mo, 10) - 1]} ${yr}`;
      return `
        <tr style="border-bottom:1px solid #141414">
          <td style="padding:10px 16px;color:#141414;font-size:14px">${label}</td>
          <td style="padding:10px 16px;text-align:center;color:#4d96ff;font-weight:700">${data.sessions}</td>
          <td style="padding:10px 16px;color:#5c5546;font-size:13px">${(data.skills || []).slice(0, 3).join(', ') || '—'}</td>
        </tr>`;
    }).join('');

    const html = `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#fdf3e3;font-family:'Space Grotesk',Arial,sans-serif;color:#141414">
        <tr><td align="center" style="padding:24px 12px">
        <div style="font-family:'Space Grotesk',Arial,sans-serif;max-width:620px;margin:0 auto;background-color:#ffffff;color:#141414;border:3px solid #141414;box-shadow:6px 6px 0 #141414">
        <div style="background-color:#ffdc58;padding:28px 24px;text-align:center;border-bottom:3px solid #141414">
          <div style="font-size:32px;margin-bottom:6px">⚽</div>
          <p style="margin:0 0 8px;font-family:'Space Mono',ui-monospace,monospace;font-size:11px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#141414">BALL KNOWLEDGE</p>
          <h1 style="margin:0;font-family:'Archivo Black','Arial Black',sans-serif;font-size:24px;line-height:1.1;letter-spacing:-.5px;text-transform:uppercase;color:#141414;font-weight:800">${reportMonthLabel} Training Report</h1>
        </div>
        <div style="padding:28px 32px 0">
          <h2 style="margin:0 0 8px;color:#141414;font-family:'Archivo Black','Arial Black',sans-serif;font-size:20px;text-transform:uppercase">Hey ${playerName},</h2>
          <p style="color:#5c5546;font-size:15px;line-height:1.7;margin:0">Here's your Ball Knowledge training summary. Keep up the work on the pitch!</p>
        </div>
        <div style="padding:24px 32px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:3px solid #141414;text-align:center">
            <tr>
              <td width="33%" style="padding:14px 8px;border-right:2px solid #141414"><div style="font-family:'Archivo Black','Arial Black',sans-serif;font-size:30px;font-weight:800;color:#141414">${currentMonthData.sessions}</div><div style="font-family:'Space Mono',ui-monospace,monospace;color:#5c5546;font-size:10px;font-weight:700;text-transform:uppercase;margin-top:4px">Sessions This Month</div></td>
              <td width="34%" style="padding:14px 8px;border-right:2px solid #141414"><div style="font-family:'Archivo Black','Arial Black',sans-serif;font-size:30px;font-weight:800;color:#2563eb">${totalAnalyses}</div><div style="font-family:'Space Mono',ui-monospace,monospace;color:#5c5546;font-size:10px;font-weight:700;text-transform:uppercase;margin-top:4px">Total Sessions</div></td>
              <td width="33%" style="padding:14px 8px"><div style="font-family:'Archivo Black','Arial Black',sans-serif;font-size:30px;font-weight:800;color:#141414">${topSkills.length}</div><div style="font-family:'Space Mono',ui-monospace,monospace;color:#5c5546;font-size:10px;font-weight:700;text-transform:uppercase;margin-top:4px">Skills Practiced</div></td>
            </tr>
          </table>
        </div>
        <div style="padding:0 32px 22px">
          <h3 style="margin:0 0 12px;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px">Coach's Summary</h3>
          <div style="background-color:#fff6de;border:2px solid #141414;padding:14px 16px;color:#141414;line-height:1.7;font-size:14px">
            ${latestSummary}
          </div>
        </div>
        <div style="padding:0 32px 22px">
          <h3 style="margin:0 0 12px;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px">Priority Fixes</h3>
          <table role="presentation" style="width:100%;border-collapse:collapse;background-color:#ffffff;border:2px solid #141414">
            <thead>
              <tr style="background:#ffdc58">
                <th style="padding:10px 12px;text-align:left;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase">Priority</th>
                <th style="padding:10px 12px;text-align:left;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase">Fix</th>
                <th style="padding:10px 12px;text-align:left;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase">Why</th>
                <th style="padding:10px 12px;text-align:left;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase">Drill</th>
              </tr>
            </thead>
            <tbody>${priorityRowsHtml}</tbody>
          </table>
        </div>
        <div style="padding:0 32px 22px">
          <h3 style="margin:0 0 12px;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px">Trend vs Last Sessions</h3>
          ${trendRowsHtml}
        </div>
        <div style="padding:0 32px 22px">
          <h3 style="margin:0 0 12px;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px">Next Session Plan</h3>
          ${nextPlanHtml}
        </div>
        <div style="padding:0 32px 22px">
          <h3 style="margin:0 0 12px;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px">Recommended Videos</h3>
          ${videoRowsHtml}
        </div>
        <div style="padding:0 32px 24px">
          <h3 style="margin:0 0 16px;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px">Top Skills (All Time)</h3>
          <table style="width:100%;border-collapse:collapse;background:#ffffff;border-radius:0;overflow:hidden">
            <thead>
              <tr style="background:#ffdc58">
                <th style="padding:10px 16px;text-align:left;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px">Skill</th>
                <th style="padding:10px 16px;text-align:center;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px">Sessions</th>
                <th style="padding:10px 16px;text-align:center;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px">Level</th>
              </tr>
            </thead>
            <tbody>${skillRowsHtml}</tbody>
          </table>
        </div>
        ${last3Months.length > 0 ? `
        <div style="padding:0 32px 24px">
          <h3 style="margin:0 0 16px;color:#141414;font-family:'Space Mono',ui-monospace,monospace;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px">Recent Months</h3>
          <table style="width:100%;border-collapse:collapse;background:#ffffff;border-radius:0;overflow:hidden">
            <thead>
              <tr style="background:#ffdc58">
                <th style="padding:10px 16px;text-align:left;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px">Month</th>
                <th style="padding:10px 16px;text-align:center;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px">Sessions</th>
                <th style="padding:10px 16px;text-align:left;color:#5c5546;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px">Skills</th>
              </tr>
            </thead>
            <tbody>${monthRowsHtml}</tbody>
          </table>
        </div>` : ''}
        <div style="padding:0 32px 32px;text-align:center">
          <a href="https://ballknowledge.up.railway.app" style="background-color:#ffdc58;color:#141414;text-decoration:none;padding:14px 40px;border-radius:0;font-weight:700;font-size:16px;display:inline-block;margin-top:8px">
            Analyze Your Next Session
          </a>
        </div>
        <div style="border-top:1px solid #141414;padding:20px 32px;text-align:center">
          <p style="color:#5c5546;font-size:12px;margin:0">Ball Knowledge · Analyze. Improve. Dominate.</p>
          <p style="color:#5c5546;font-size:11px;margin:6px 0 0">You requested this report from your Ball Knowledge account.</p>
        </div>
      </div></td></tr></table>`;

    await resend.emails.send({
      from: 'Ball Knowledge <onboarding@resend.dev>',
      to: playerEmail,
      subject: `Your ${reportMonthLabel} Training Report — Ball Knowledge`,
      html,
    });

    console.log(`[BK] Monthly report emailed to ${playerEmail}`);
    res.json({ ok: true, message: `Report sent to ${playerEmail}` });
  } catch (e) {
    console.error('[BK] player-report/email error:', e.message);
    res.status(500).json({ ok: false, error: 'Failed to send report email' });
  }
});

/* ---------- Global error handlers ---------- */
process.on('uncaughtException', (error) => {
  console.error('[BK] Uncaught Exception:', error);
  console.error('[BK] Stack:', error.stack);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[BK] Unhandled Rejection at:', promise);
  console.error('[BK] Reason:', reason);
});

/* ---------- Start server ---------- */
async function start() {
  try {
    await initDB();
  } catch (e) {
    console.error('[BK] CRITICAL: Could not initialise database:', e.message);
    console.error('[BK] Server will start but DB operations will fail.');
  }
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[BK] Server running on http://localhost:${PORT}`);
    console.log(`[BK] PostgreSQL: connected`);
    console.log(`[BK] Gemini AI configured: ${genAI ? 'YES' : 'NO'}`);
    console.log(`[BK] Stripe configured: ${stripe ? 'YES' : 'NO'} (key starts with: ${STRIPE_SECRET ? STRIPE_SECRET.substring(0, 7) + '...' : 'EMPTY'})`);
    console.log(`[BK] Resend configured: ${resend ? 'YES' : 'NO'}`);
    console.log(`[BK] Admin emails: ${ADMIN_EMAILS.length ? ADMIN_EMAILS.join(', ') : 'none'}`);
    console.log(`[BK] Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`[BK] Server is listening and ready for requests`);
  });

  server.on('error', (error) => {
    console.error('[BK] Server error:', error);
    if (error.code === 'EADDRINUSE') {
      console.error(`[BK] Port ${PORT} is already in use`);
      process.exit(1);
    }
  });
}

start();
