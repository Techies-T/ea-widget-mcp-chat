const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '../data');
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'mcp_chat.db');
const db = new sqlite3.Database(DB_PATH);

function initDb() {
    return new Promise((resolve, reject) => {
        db.serialize(() => {
            db.run(`CREATE TABLE IF NOT EXISTS mcp_tasks (
                id TEXT PRIMARY KEY,
                user_id INTEGER,
                server_id TEXT,
                prompt TEXT,
                status TEXT NOT NULL,
                phase TEXT DEFAULT 'pending',
                progress_message TEXT,
                current_turn INTEGER DEFAULT 0,
                checkpoint_artifacts TEXT,
                partial_output TEXT,
                pipeline_domain TEXT,
                model_name TEXT,
                result TEXT,
                error TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`, (err) => {
                if (err) {
                    return reject(err);
                }

                const alterStatements = [
                    "ALTER TABLE mcp_tasks ADD COLUMN phase TEXT DEFAULT 'pending'",
                    "ALTER TABLE mcp_tasks ADD COLUMN checkpoint_artifacts TEXT",
                    "ALTER TABLE mcp_tasks ADD COLUMN partial_output TEXT",
                    "ALTER TABLE mcp_tasks ADD COLUMN pipeline_domain TEXT",
                    "ALTER TABLE mcp_tasks ADD COLUMN model_name TEXT"
                ];

                let completed = 0;
                alterStatements.forEach((sql) => {
                    db.run(sql, () => {
                        // Ignore duplicate column error on existing databases
                        completed += 1;
                        if (completed === alterStatements.length) {
                            // サーバー再起動前に pending / running のまま残った孤児タスクを failed に遷移させ、
                            // /tasks/active による永久ローディング復帰を防ぎつつチェックポイント再開を可能にする
                            db.run(
                                `UPDATE mcp_tasks
                                 SET status = 'failed',
                                     phase = 'failed',
                                     error = 'サーバー再起動により中断されました',
                                     progress_message = 'サーバー再起動により中断されました',
                                     updated_at = CURRENT_TIMESTAMP
                                 WHERE status IN ('pending', 'running')`,
                                (cleanupErr) => {
                                    if (cleanupErr) {
                                        console.warn('[DB] Orphaned task cleanup warning:', cleanupErr.message);
                                    }
                                    resolve();
                                }
                            );
                        }
                    });
                });
            });
        });
    });
}

module.exports = {
    db,
    initDb,
    DB_PATH
};
