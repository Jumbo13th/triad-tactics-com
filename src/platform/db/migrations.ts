export type Migration = {
	id: number;
	name: string;
	up: string;
};

export const migrations: Migration[] = [
	{
		id: 1,
		name: 'initial_schema',
		up: `
			CREATE TABLE IF NOT EXISTS applications (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				email TEXT NOT NULL,
				steamid64 TEXT NOT NULL,
				persona_name TEXT,
				answers TEXT NOT NULL,
				ip_address TEXT,
				locale TEXT,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP
			);

			CREATE TABLE IF NOT EXISTS steam_sessions (
				id TEXT PRIMARY KEY,
				redirect_path TEXT NOT NULL,
				steamid64 TEXT,
				persona_name TEXT,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP
			);

			CREATE INDEX IF NOT EXISTS idx_applications_email ON applications(email);
			CREATE INDEX IF NOT EXISTS idx_applications_steamid64 ON applications(steamid64);
			CREATE INDEX IF NOT EXISTS idx_applications_created_at ON applications(created_at);
			CREATE INDEX IF NOT EXISTS idx_sessions_created_at ON steam_sessions(created_at);
		`
	},
	{
		id: 2,
		name: 'unique_steamid64',
		up: `
			-- Enforce one application per Steam account.
			-- If historical duplicates exist, keep the earliest submission and remove the rest.
			DELETE FROM applications
			WHERE id NOT IN (
				SELECT MIN(id)
				FROM applications
				GROUP BY steamid64
			);

			CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_steamid64_unique
			ON applications(steamid64);
		`
	},
	{
		id: 3,
		name: 'answers_verified_game_access',
		up: `
			-- Migrate legacy Steam verification fields in answers JSON:
			-- - infer verified_game_access=true when legacy indicates verification
			-- - remove legacy keys (arma_reforger_owned, ownership_check)
			-- Guard with json_valid() to avoid failing if any corrupted rows exist.
			UPDATE applications
			SET answers = json_remove(
				CASE
					WHEN json_type(answers, '$.verified_game_access') IS NULL
						AND (
							json_extract(answers, '$.arma_reforger_owned') = 1
							OR json_extract(answers, '$.ownership_check') = 'verified'
						)
					THEN json_set(answers, '$.verified_game_access', 1)
					ELSE answers
				END,
				'$.arma_reforger_owned',
				'$.ownership_check'
			)
			WHERE json_valid(answers) = 1
				AND (
					json_type(answers, '$.arma_reforger_owned') IS NOT NULL
					OR json_type(answers, '$.ownership_check') IS NOT NULL
					OR json_type(answers, '$.verified_game_access') IS NOT NULL
				);
		`
	},
	{
		id: 4,
		name: 'users_identities_rename_requests_application_confirmation_and_outbox',
		up: `
			-- Add application confirmation metadata.
			ALTER TABLE applications ADD COLUMN confirmed_at DATETIME;
			ALTER TABLE applications ADD COLUMN confirmed_by_steamid64 TEXT;
			ALTER TABLE applications ADD COLUMN approval_email_sent_at DATETIME;
			-- Link applications to stable users (internal integer id).
			ALTER TABLE applications ADD COLUMN user_id INTEGER;
			CREATE INDEX IF NOT EXISTS idx_applications_confirmed_at ON applications(confirmed_at);
			CREATE INDEX IF NOT EXISTS idx_applications_user_id ON applications(user_id);
			CREATE INDEX IF NOT EXISTS idx_applications_approval_email_sent_at
				ON applications(approval_email_sent_at);

			-- Users represent people in our system (stable user_id).
			-- Identities link external providers (Steam now, others later) to a user.
			CREATE TABLE IF NOT EXISTS users (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				player_confirmed_at DATETIME,
				confirmed_application_id INTEGER,
				current_callsign TEXT,
				FOREIGN KEY (confirmed_application_id) REFERENCES applications(id)
			);
			CREATE INDEX IF NOT EXISTS idx_users_player_confirmed_at ON users(player_confirmed_at);
			CREATE INDEX IF NOT EXISTS idx_users_current_callsign ON users(current_callsign);

			-- Active rename requirements live in a dedicated table.
			CREATE TABLE IF NOT EXISTS rename_requirements (
				user_id INTEGER PRIMARY KEY,
				required_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				required_by_steamid64 TEXT,
				reason TEXT,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_rename_requirements_required_at ON rename_requirements(required_at);

			CREATE TABLE IF NOT EXISTS user_identities (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				user_id INTEGER NOT NULL,
				provider TEXT NOT NULL,
				provider_user_id TEXT NOT NULL,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
				UNIQUE(provider, provider_user_id)
			);
			CREATE INDEX IF NOT EXISTS idx_user_identities_user_id ON user_identities(user_id);

			-- Backfill users for existing applications.
			-- We have a unique index on applications(steamid64), so each application maps 1:1 to a user.
			UPDATE applications
			SET user_id = COALESCE(user_id, id)
			WHERE user_id IS NULL;

			INSERT INTO users (id, current_callsign, created_at)
			SELECT
				a.user_id,
				CASE
					WHEN json_valid(a.answers) = 1
						AND json_type(a.answers, '$.callsign') IS NOT NULL
						AND TRIM(COALESCE(json_extract(a.answers, '$.callsign'), '')) != ''
					THEN TRIM(json_extract(a.answers, '$.callsign'))
					ELSE ('Steam_' || a.steamid64)
				END,
				a.created_at
			FROM applications a
			WHERE a.user_id IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id);

			INSERT INTO user_identities (user_id, provider, provider_user_id, created_at)
			SELECT a.user_id, 'steam', a.steamid64, a.created_at
			FROM applications a
			WHERE a.user_id IS NOT NULL
				AND a.steamid64 IS NOT NULL
				AND a.steamid64 != ''
				AND NOT EXISTS (
					SELECT 1
					FROM user_identities ui
					WHERE ui.provider = 'steam' AND ui.provider_user_id = a.steamid64
				);

			-- Enforce one application per user.
			-- Production should already be safe (unique_steamid64), but keep this guard for any historical data.
			DELETE FROM applications
			WHERE user_id IS NOT NULL
				AND id NOT IN (
					SELECT MIN(id)
					FROM applications
					WHERE user_id IS NOT NULL
					GROUP BY user_id
				);

			CREATE UNIQUE INDEX IF NOT EXISTS idx_applications_user_id_unique
				ON applications(user_id)
				WHERE user_id IS NOT NULL;

			-- Rename requests are created by users when admins required a rename.
			CREATE TABLE IF NOT EXISTS rename_requests (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				user_id INTEGER NOT NULL,
				old_callsign TEXT,
				new_callsign TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				decided_at DATETIME,
				decided_by_steamid64 TEXT,
				decline_reason TEXT,
				FOREIGN KEY (user_id) REFERENCES users(id)
			);
			CREATE INDEX IF NOT EXISTS idx_rename_requests_user_id ON rename_requests(user_id);
			CREATE INDEX IF NOT EXISTS idx_rename_requests_status ON rename_requests(status);
			CREATE INDEX IF NOT EXISTS idx_rename_requests_created_at ON rename_requests(created_at);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_rename_requests_pending_unique
				ON rename_requests(user_id)
				WHERE status = 'pending';

			-- Callsign uniqueness should be enforced on the canonical field: users.current_callsign.
			UPDATE users
			SET current_callsign = TRIM(current_callsign)
			WHERE current_callsign IS NOT NULL;

			-- Ensure every user has a stable, valid callsign. Use Steam_<steamid64> as fallback.
			UPDATE users
			SET current_callsign = (
				'Steam_' || (
					SELECT ui.provider_user_id
					FROM user_identities ui
					WHERE ui.user_id = users.id AND ui.provider = 'steam'
					LIMIT 1
				)
			)
			WHERE current_callsign IS NULL OR TRIM(current_callsign) = '';

			-- If duplicates exist, keep the lowest user id as canonical and set the rest to Steam_<steamid64>.
			UPDATE users
			SET current_callsign = (
				'Steam_' || (
					SELECT ui.provider_user_id
					FROM user_identities ui
					WHERE ui.user_id = users.id AND ui.provider = 'steam'
					LIMIT 1
				)
			)
			WHERE current_callsign IS NOT NULL
				AND TRIM(current_callsign) != ''
				AND id NOT IN (
					SELECT MIN(id)
					FROM users
					WHERE current_callsign IS NOT NULL AND TRIM(current_callsign) != ''
					GROUP BY LOWER(current_callsign)
				);

			CREATE UNIQUE INDEX IF NOT EXISTS idx_users_current_callsign_unique
				ON users(LOWER(current_callsign))
				WHERE current_callsign IS NOT NULL AND TRIM(current_callsign) != '';

			CREATE TABLE IF NOT EXISTS email_outbox (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				type TEXT NOT NULL,
				application_id INTEGER,
				payload TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
				attempts INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				last_error_details TEXT,
				next_attempt_at DATETIME,
				processing_at DATETIME,
				sent_at DATETIME,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
			);
			CREATE INDEX IF NOT EXISTS idx_email_outbox_status
				ON email_outbox(status, next_attempt_at);
			CREATE INDEX IF NOT EXISTS idx_email_outbox_type
				ON email_outbox(type);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_email_outbox_pending_unique
				ON email_outbox(type, application_id)
				WHERE status IN ('pending', 'processing');
		`
	},
	{
		id: 5,
		name: 'email_outbox_allow_multiple_per_application',
		up: `
			DROP INDEX IF EXISTS idx_email_outbox_pending_unique;

			-- Mark legacy pending outbox rows as failed if they lack the new subject/textContent fields.
			UPDATE email_outbox
			SET status = 'failed',
				last_error = 'schema_mismatch',
				last_error_details = 'Outbox payload missing subject/textContent after schema change',
				updated_at = CURRENT_TIMESTAMP
			WHERE status IN ('pending', 'processing')
				AND (
					json_type(payload, '$.subject') IS NULL
					OR json_type(payload, '$.textContent') IS NULL
				);

			ALTER TABLE email_outbox ADD COLUMN user_id INTEGER;
			UPDATE email_outbox
			SET user_id = (
				SELECT a.user_id
				FROM applications a
				WHERE a.id = email_outbox.application_id
				LIMIT 1
			)
			WHERE user_id IS NULL AND application_id IS NOT NULL;

			CREATE TABLE IF NOT EXISTS email_outbox_new (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				type TEXT NOT NULL,
				user_id INTEGER,
				payload TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
				attempts INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				last_error_details TEXT,
				next_attempt_at DATETIME,
				processing_at DATETIME,
				sent_at DATETIME,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
			);

			INSERT INTO email_outbox_new (
				id,
				type,
				user_id,
				payload,
				status,
				attempts,
				last_error,
				last_error_details,
				next_attempt_at,
				processing_at,
				sent_at,
				created_at,
				updated_at
			)
			SELECT
				id,
				type,
				user_id,
				payload,
				status,
				attempts,
				last_error,
				last_error_details,
				next_attempt_at,
				processing_at,
				sent_at,
				created_at,
				updated_at
			FROM email_outbox;

			DROP TABLE email_outbox;
			ALTER TABLE email_outbox_new RENAME TO email_outbox;

			CREATE INDEX IF NOT EXISTS idx_email_outbox_status
				ON email_outbox(status, next_attempt_at);
			CREATE INDEX IF NOT EXISTS idx_email_outbox_type
				ON email_outbox(type);
			CREATE INDEX IF NOT EXISTS idx_email_outbox_user_id
				ON email_outbox(user_id);
		`
	},
	{
		id: 6,
		name: 'content_settings',
		up: `
			CREATE TABLE IF NOT EXISTS content_settings (
				key TEXT PRIMARY KEY,
				value TEXT,
				updated_by TEXT,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
			);

			CREATE INDEX IF NOT EXISTS idx_content_settings_updated_at
				ON content_settings(updated_at);
		`
	},
	{
		id: 7,
		name: 'discord_identity',
		up: `
			ALTER TABLE users ADD COLUMN discord_id TEXT;
			ALTER TABLE users ADD COLUMN discord_token_encrypted TEXT;
			ALTER TABLE users ADD COLUMN discord_token_iv TEXT;

			CREATE UNIQUE INDEX IF NOT EXISTS idx_users_discord_id
				ON users(discord_id)
				WHERE discord_id IS NOT NULL;
		`
	},
	{
		id: 8,
		name: 'missions_and_badges',
		up: `
			CREATE TABLE IF NOT EXISTS missions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				short_code TEXT,
				status TEXT NOT NULL CHECK(status IN ('draft', 'published', 'archived')),
				title TEXT NOT NULL DEFAULT '',
				description TEXT NOT NULL DEFAULT '',
				starts_at DATETIME,
				server_name TEXT NOT NULL DEFAULT '',
				server_host TEXT NOT NULL DEFAULT '',
				server_port INTEGER,
				early_password TEXT,
				final_password TEXT,
				server_details_hidden INTEGER NOT NULL DEFAULT 0 CHECK(server_details_hidden IN (0, 1)),
				priority_claim_opens_at DATETIME,
				priority_claim_manual_state TEXT NOT NULL DEFAULT 'default'
					CHECK(priority_claim_manual_state IN ('default', 'open', 'closed')),
				regular_join_enabled INTEGER NOT NULL DEFAULT 0 CHECK(regular_join_enabled IN (0, 1)),
				priority_gameplay_released_at DATETIME,
				regular_gameplay_released_at DATETIME,
				slotting_json TEXT NOT NULL,
				slotting_revision INTEGER NOT NULL DEFAULT 1,
				settings_revision INTEGER NOT NULL DEFAULT 1,
				published_at DATETIME,
				archived_at DATETIME,
				archive_status TEXT CHECK(archive_status IN ('completed', 'canceled')),
				archive_reason TEXT,
				archive_result_json TEXT,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				created_by_steamid64 TEXT,
				updated_by_steamid64 TEXT,
				published_by_steamid64 TEXT,
				archived_by_steamid64 TEXT
			);

			CREATE UNIQUE INDEX IF NOT EXISTS idx_missions_short_code_unique
				ON missions(LOWER(short_code))
				WHERE short_code IS NOT NULL AND TRIM(short_code) != '';
			CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
			CREATE INDEX IF NOT EXISTS idx_missions_published_at ON missions(published_at);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_missions_single_published
				ON missions(status)
				WHERE status = 'published';
			CREATE UNIQUE INDEX IF NOT EXISTS idx_missions_single_draft
				ON missions(status)
				WHERE status = 'draft';

			CREATE TABLE IF NOT EXISTS badge_types (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				label TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'retired')),
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				created_by_steamid64 TEXT,
				updated_by_steamid64 TEXT
			);

			CREATE TABLE IF NOT EXISTS user_badges (
				user_id INTEGER NOT NULL,
				badge_type_id INTEGER NOT NULL,
				assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				assigned_by_steamid64 TEXT NOT NULL,
				PRIMARY KEY (user_id, badge_type_id),
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
				FOREIGN KEY (badge_type_id) REFERENCES badge_types(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_user_badges_badge_type_id
				ON user_badges(badge_type_id);

			CREATE TABLE IF NOT EXISTS mission_priority_badges (
				mission_id INTEGER NOT NULL,
				badge_type_id INTEGER NOT NULL,
				PRIMARY KEY (mission_id, badge_type_id),
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
				FOREIGN KEY (badge_type_id) REFERENCES badge_types(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_mission_priority_badges_badge_type_id
				ON mission_priority_badges(badge_type_id);

			CREATE TABLE IF NOT EXISTS mission_regular_joins (
				mission_id INTEGER NOT NULL,
				user_id INTEGER NOT NULL,
				joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				joined_by_steamid64 TEXT NOT NULL,
				PRIMARY KEY (mission_id, user_id),
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_mission_regular_joins_user_id
				ON mission_regular_joins(user_id);

			CREATE TABLE IF NOT EXISTS mission_regular_release_snapshot (
				mission_id INTEGER NOT NULL,
				user_id INTEGER NOT NULL,
				released_at DATETIME NOT NULL,
				PRIMARY KEY (mission_id, user_id),
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_mission_regular_release_snapshot_user_id
				ON mission_regular_release_snapshot(user_id);

			CREATE TABLE IF NOT EXISTS mission_audit_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				mission_id INTEGER NOT NULL,
				actor_user_id INTEGER,
				actor_steamid64 TEXT,
				event_type TEXT NOT NULL,
				payload TEXT NOT NULL,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
				FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
			);

			CREATE INDEX IF NOT EXISTS idx_mission_audit_events_mission_created
				ON mission_audit_events(mission_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_mission_audit_events_type
				ON mission_audit_events(event_type);

			DROP INDEX IF EXISTS idx_content_settings_updated_at;
			DROP TABLE IF EXISTS content_settings;
		`
	},
	{
		id: 9,
		name: 'mission_gameplay_progress_flags_and_public_updates',
		up: `
			ALTER TABLE missions ADD COLUMN priority_gameplay_ever_released INTEGER NOT NULL DEFAULT 0 CHECK(priority_gameplay_ever_released IN (0, 1));
			ALTER TABLE missions ADD COLUMN regular_gameplay_ever_released INTEGER NOT NULL DEFAULT 0 CHECK(regular_gameplay_ever_released IN (0, 1));

			UPDATE missions
			SET priority_gameplay_ever_released = CASE WHEN priority_gameplay_released_at IS NOT NULL THEN 1 ELSE 0 END,
				regular_gameplay_ever_released = CASE WHEN regular_gameplay_released_at IS NOT NULL THEN 1 ELSE 0 END;

			CREATE TABLE IF NOT EXISTS mission_public_updates (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				mission_id INTEGER NOT NULL,
				kind TEXT NOT NULL CHECK(kind IN (
					'squads_slotting_started',
					'priority_slotting_started',
					'regular_slotting_started',
					'game_started_wait_next_episode'
				)),
				episode_number INTEGER CHECK(episode_number IS NULL OR episode_number > 0),
				total_episodes INTEGER CHECK(total_episodes IS NULL OR total_episodes > 0),
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				created_by_steamid64 TEXT,
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_mission_public_updates_mission_created
				ON mission_public_updates(mission_id, created_at DESC, id DESC);
		`
	},
	{
		id: 10,
		name: 'rename_squad_access_to_unit',
		up: `
			-- Rename slot access type 'squad' → 'unit' in slotting JSON blobs
			UPDATE missions
			SET slotting_json = REPLACE(slotting_json, '"access":"squad"', '"access":"unit"')
			WHERE slotting_json LIKE '%"access":"squad"%';

			-- Recreate mission_public_updates with updated CHECK constraint
			CREATE TABLE mission_public_updates_new (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				mission_id INTEGER NOT NULL,
				kind TEXT NOT NULL CHECK(kind IN (
					'units_slotting_started',
					'priority_slotting_started',
					'regular_slotting_started',
					'game_started_wait_next_episode'
				)),
				episode_number INTEGER CHECK(episode_number IS NULL OR episode_number > 0),
				total_episodes INTEGER CHECK(total_episodes IS NULL OR total_episodes > 0),
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				created_by_steamid64 TEXT,
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
			);

			INSERT INTO mission_public_updates_new (id, mission_id, kind, episode_number, total_episodes, created_at, created_by_steamid64)
			SELECT id, mission_id,
				CASE WHEN kind = 'squads_slotting_started' THEN 'units_slotting_started' ELSE kind END,
				episode_number, total_episodes, created_at, created_by_steamid64
			FROM mission_public_updates;

			DROP TABLE mission_public_updates;

			ALTER TABLE mission_public_updates_new RENAME TO mission_public_updates;

			CREATE INDEX IF NOT EXISTS idx_mission_public_updates_mission_created
				ON mission_public_updates(mission_id, created_at DESC, id DESC);
		`
	},
	{
		id: 11,
		name: 'units',
		up: `
			CREATE TABLE IF NOT EXISTS units (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL,
				tag TEXT NOT NULL,
				description TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL DEFAULT 'unverified' CHECK(status IN ('unverified', 'verified')),
				avatar_data TEXT,
				avatar_mime TEXT,
				leader_user_id INTEGER,
				slots_allocated INTEGER NOT NULL DEFAULT 0,
				member_names TEXT NOT NULL DEFAULT '',
				history TEXT NOT NULL DEFAULT '',
				other_projects TEXT NOT NULL DEFAULT '',
				join_message TEXT NOT NULL DEFAULT '',
				created_by_user_id INTEGER NOT NULL,
				verified_at DATETIME,
				verified_by_steamid64 TEXT,
				unverified_at DATETIME,
				unverified_by_steamid64 TEXT,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (leader_user_id) REFERENCES users(id) ON DELETE SET NULL,
				FOREIGN KEY (created_by_user_id) REFERENCES users(id)
			);

			CREATE UNIQUE INDEX IF NOT EXISTS idx_units_tag_unique
				ON units(LOWER(tag));

			CREATE UNIQUE INDEX IF NOT EXISTS idx_units_name_unique
				ON units(LOWER(name));

			CREATE INDEX IF NOT EXISTS idx_units_status ON units(status);
			CREATE INDEX IF NOT EXISTS idx_units_leader ON units(leader_user_id);

			CREATE TABLE IF NOT EXISTS unit_memberships (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				unit_id INTEGER NOT NULL,
				user_id INTEGER NOT NULL,
				role TEXT NOT NULL CHECK(role IN ('member', 'applicant')),
				message TEXT NOT NULL DEFAULT '',
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
				UNIQUE(unit_id, user_id)
			);

			CREATE INDEX IF NOT EXISTS idx_unit_memberships_unit ON unit_memberships(unit_id);
			CREATE INDEX IF NOT EXISTS idx_unit_memberships_user ON unit_memberships(user_id);
			CREATE INDEX IF NOT EXISTS idx_unit_memberships_role ON unit_memberships(role);

			CREATE TABLE IF NOT EXISTS unit_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				unit_id INTEGER NOT NULL,
				kind TEXT NOT NULL,
				actor_callsign TEXT,
				target_callsign TEXT,
				meta TEXT,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_unit_events_unit ON unit_events(unit_id, created_at DESC);
		`
	},
	{
		id: 12,
		name: 'unit_slotting',
		up: `
			ALTER TABLE missions ADD COLUMN unit_slotting_manual_state TEXT NOT NULL DEFAULT 'open'
				CHECK(unit_slotting_manual_state IN ('closed', 'open'));
			ALTER TABLE missions ADD COLUMN unit_gameplay_released_at DATETIME;
			ALTER TABLE missions ADD COLUMN unit_gameplay_ever_released INTEGER NOT NULL DEFAULT 0;

			CREATE TABLE IF NOT EXISTS mission_unit_assignments (
				mission_id INTEGER NOT NULL,
				unit_id INTEGER NOT NULL,
				side_id TEXT NOT NULL,
				assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				assigned_by_steamid64 TEXT,
				PRIMARY KEY (mission_id, unit_id),
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_mua_mission ON mission_unit_assignments(mission_id);
		`
	},
	{
		id: 13,
		name: 'episode_slotting',
		up: `
			CREATE TABLE IF NOT EXISTS mission_episode_slotting (
				mission_id INTEGER NOT NULL,
				episode_number INTEGER NOT NULL CHECK(episode_number >= 1),
				slotting_json TEXT NOT NULL,
				slotting_revision INTEGER NOT NULL DEFAULT 1,
				PRIMARY KEY (mission_id, episode_number),
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_mes_mission ON mission_episode_slotting(mission_id);

			INSERT INTO mission_episode_slotting (mission_id, episode_number, slotting_json, slotting_revision)
			SELECT id, 1, slotting_json, slotting_revision
			FROM missions
			WHERE slotting_json IS NOT NULL AND slotting_json != '';

			CREATE TRIGGER IF NOT EXISTS trg_mission_episode_slotting_insert
			AFTER INSERT ON missions
			BEGIN
				INSERT OR IGNORE INTO mission_episode_slotting (mission_id, episode_number, slotting_json, slotting_revision)
				VALUES (NEW.id, 1, NEW.slotting_json, NEW.slotting_revision);
			END;

			CREATE TABLE IF NOT EXISTS mission_unit_assignments_new (
				mission_id INTEGER NOT NULL,
				unit_id INTEGER NOT NULL,
				side_id TEXT NOT NULL,
				episode_number INTEGER NOT NULL DEFAULT 1 CHECK(episode_number >= 1),
				assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				assigned_by_steamid64 TEXT,
				PRIMARY KEY (mission_id, episode_number, unit_id),
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE
			);

			INSERT OR IGNORE INTO mission_unit_assignments_new (mission_id, unit_id, side_id, episode_number, assigned_at, assigned_by_steamid64)
			SELECT mission_id, unit_id, side_id, 1, assigned_at, assigned_by_steamid64
			FROM mission_unit_assignments;

			DROP TABLE mission_unit_assignments;
			ALTER TABLE mission_unit_assignments_new RENAME TO mission_unit_assignments;

			CREATE INDEX IF NOT EXISTS idx_mua_mission ON mission_unit_assignments(mission_id);
		`
	},
	{
		id: 14,
		name: 'arma_guid',
		up: `
			ALTER TABLE users ADD COLUMN arma_guid TEXT;

			CREATE UNIQUE INDEX IF NOT EXISTS idx_users_arma_guid_unique
				ON users(LOWER(arma_guid))
				WHERE arma_guid IS NOT NULL AND TRIM(arma_guid) != '';
		`
	},
	{
		id: 15,
		name: 'sanctions',
		up: `
			CREATE TABLE IF NOT EXISTS sanctions (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				user_id INTEGER NOT NULL,
				type TEXT NOT NULL CHECK(type IN ('site_ban', 'server_ban', 'strike')),
				reason TEXT NOT NULL DEFAULT '',
				expires_at DATETIME,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				created_by_steamid64 TEXT NOT NULL,
				cancelled_at DATETIME,
				cancelled_by_steamid64 TEXT,
				cancelled_reason TEXT,
				auto_generated INTEGER NOT NULL DEFAULT 0 CHECK(auto_generated IN (0, 1)),
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_sanctions_user_id ON sanctions(user_id);
			CREATE INDEX IF NOT EXISTS idx_sanctions_type ON sanctions(type);
			CREATE INDEX IF NOT EXISTS idx_sanctions_active
				ON sanctions(type, expires_at)
				WHERE cancelled_at IS NULL;
			CREATE INDEX IF NOT EXISTS idx_sanctions_created_at ON sanctions(created_at DESC);
		`
	},
	{
		id: 16,
		name: 'sanctions_expiry_update',
		up: `
			ALTER TABLE sanctions ADD COLUMN original_expires_at DATETIME;
			ALTER TABLE sanctions ADD COLUMN expires_updated_by_steamid64 TEXT;
		`
	},
	{
		id: 17,
		name: 'rotation',
		up: `
			CREATE TABLE IF NOT EXISTS rotation_config (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				side_a_name TEXT NOT NULL DEFAULT 'Side Alpha',
				side_b_name TEXT NOT NULL DEFAULT 'Side Beta',
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_by_steamid64 TEXT
			);

			CREATE TABLE IF NOT EXISTS rotation_unit_assignments (
				unit_id INTEGER NOT NULL PRIMARY KEY,
				side TEXT NOT NULL CHECK(side IN ('a', 'b')),
				position INTEGER NOT NULL DEFAULT 0,
				assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_rua_side ON rotation_unit_assignments(side);

			CREATE TABLE IF NOT EXISTS rotation_commander_schedule (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				position INTEGER NOT NULL DEFAULT 0,
				side_a_unit_id INTEGER NOT NULL,
				side_b_unit_id INTEGER NOT NULL,
				scheduled_date TEXT NOT NULL,
				FOREIGN KEY (side_a_unit_id) REFERENCES units(id) ON DELETE CASCADE,
				FOREIGN KEY (side_b_unit_id) REFERENCES units(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_rcs_position
				ON rotation_commander_schedule(position);
		`
	},
	{
		id: 18,
		name: 'rotation_commander_schedule_paired',
		up: `
			DROP TABLE IF EXISTS rotation_commander_schedule;

			CREATE TABLE IF NOT EXISTS rotation_commander_schedule (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				position INTEGER NOT NULL DEFAULT 0,
				side_a_unit_id INTEGER NOT NULL,
				side_b_unit_id INTEGER NOT NULL,
				scheduled_date TEXT NOT NULL,
				FOREIGN KEY (side_a_unit_id) REFERENCES units(id) ON DELETE CASCADE,
				FOREIGN KEY (side_b_unit_id) REFERENCES units(id) ON DELETE CASCADE
			);

			CREATE INDEX IF NOT EXISTS idx_rcs_position
				ON rotation_commander_schedule(position);
		`
	},
	{
		id: 19,
		name: 'rotation_side_colors',
		up: `
			ALTER TABLE rotation_config ADD COLUMN side_a_color TEXT NOT NULL DEFAULT '#3b82f6';
			ALTER TABLE rotation_config ADD COLUMN side_b_color TEXT NOT NULL DEFAULT '#ef4444';
		`
	},
	{
		id: 20,
		name: 'mission_image',
		up: `
			ALTER TABLE missions ADD COLUMN image_data TEXT;
			ALTER TABLE missions ADD COLUMN image_mime TEXT;
		`
	},
	{
		id: 21,
		name: 'mission_priority_discord_flags',
		up: `
			ALTER TABLE missions ADD COLUMN priority_discord_sent INTEGER NOT NULL DEFAULT 0;
			ALTER TABLE missions ADD COLUMN skip_priority_discord INTEGER NOT NULL DEFAULT 0;
		`
	},
	{
		id: 22,
		name: 'badge_type_discord_role_id',
		up: `
			ALTER TABLE badge_types ADD COLUMN discord_role_id TEXT DEFAULT NULL;
		`
	},
	{
		id: 23,
		name: 'unit_deputy_role',
		up: `
			CREATE TABLE unit_memberships_new (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				unit_id INTEGER NOT NULL,
				user_id INTEGER NOT NULL,
				role TEXT NOT NULL CHECK(role IN ('member', 'applicant', 'deputy')),
				message TEXT NOT NULL DEFAULT '',
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
				UNIQUE(unit_id, user_id)
			);

			INSERT INTO unit_memberships_new (id, unit_id, user_id, role, message, created_at, updated_at)
			SELECT id, unit_id, user_id, role, message, created_at, updated_at
			FROM unit_memberships;

			DROP TABLE unit_memberships;
			ALTER TABLE unit_memberships_new RENAME TO unit_memberships;

			CREATE INDEX IF NOT EXISTS idx_unit_memberships_unit ON unit_memberships(unit_id);
			CREATE INDEX IF NOT EXISTS idx_unit_memberships_user ON unit_memberships(user_id);
			CREATE INDEX IF NOT EXISTS idx_unit_memberships_role ON unit_memberships(role);
		`
	},
	{
		id: 24,
		name: 'mission_game_mode',
		up: `
			ALTER TABLE missions ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'standard'
				CHECK(game_mode IN ('standard', 'simple'));
		`
	},
	{
		id: 25,
		name: 'unit_leader_role',
		up: `
			-- Save membership data + leader mapping before any table drops
			CREATE TEMP TABLE _memberships_backup AS
			SELECT um.id, um.unit_id, um.user_id,
				CASE
					WHEN um.user_id = u.leader_user_id THEN 'leader'
					ELSE um.role
				END AS role,
				um.message, um.created_at, um.updated_at
			FROM unit_memberships um
			JOIN units u ON u.id = um.unit_id;

			-- Also capture leaders who had no membership row
			CREATE TEMP TABLE _missing_leaders AS
			SELECT u.id AS unit_id, u.leader_user_id AS user_id
			FROM units u
			WHERE u.leader_user_id IS NOT NULL
				AND NOT EXISTS (
					SELECT 1 FROM unit_memberships
					WHERE unit_id = u.id AND user_id = u.leader_user_id
				);

			-- Step 1: Rebuild units table (removes leader_user_id).
			-- This cascades and wipes unit_memberships — that's OK, we have the backup.
			CREATE TABLE units_new (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL,
				tag TEXT NOT NULL,
				description TEXT NOT NULL DEFAULT '',
				status TEXT NOT NULL DEFAULT 'unverified' CHECK(status IN ('unverified', 'verified')),
				avatar_data TEXT,
				avatar_mime TEXT,
				slots_allocated INTEGER NOT NULL DEFAULT 0,
				member_names TEXT NOT NULL DEFAULT '',
				history TEXT NOT NULL DEFAULT '',
				other_projects TEXT NOT NULL DEFAULT '',
				join_message TEXT NOT NULL DEFAULT '',
				created_by_user_id INTEGER NOT NULL,
				verified_at DATETIME,
				verified_by_steamid64 TEXT,
				unverified_at DATETIME,
				unverified_by_steamid64 TEXT,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (created_by_user_id) REFERENCES users(id)
			);

			INSERT INTO units_new (id, name, tag, description, status, avatar_data, avatar_mime, slots_allocated,
				member_names, history, other_projects, join_message, created_by_user_id,
				verified_at, verified_by_steamid64, unverified_at, unverified_by_steamid64, created_at, updated_at)
			SELECT id, name, tag, description, status, avatar_data, avatar_mime, slots_allocated,
				member_names, history, other_projects, join_message, created_by_user_id,
				verified_at, verified_by_steamid64, unverified_at, unverified_by_steamid64, created_at, updated_at
			FROM units;

			DROP TABLE units;
			ALTER TABLE units_new RENAME TO units;

			CREATE UNIQUE INDEX IF NOT EXISTS idx_units_tag_unique ON units(LOWER(tag));
			CREATE UNIQUE INDEX IF NOT EXISTS idx_units_name_unique ON units(LOWER(name));
			CREATE INDEX IF NOT EXISTS idx_units_status ON units(status);

			-- Step 2: Rebuild unit_memberships with 'leader' role support.
			DROP TABLE unit_memberships;

			CREATE TABLE unit_memberships (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				unit_id INTEGER NOT NULL,
				user_id INTEGER NOT NULL,
				role TEXT NOT NULL CHECK(role IN ('member', 'applicant', 'deputy', 'leader')),
				message TEXT NOT NULL DEFAULT '',
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE,
				FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
				UNIQUE(unit_id, user_id)
			);

			INSERT INTO unit_memberships (id, unit_id, user_id, role, message, created_at, updated_at)
			SELECT id, unit_id, user_id, role, message, created_at, updated_at
			FROM _memberships_backup;

			-- Insert missing leader memberships
			INSERT OR IGNORE INTO unit_memberships (unit_id, user_id, role)
			SELECT unit_id, user_id, 'leader'
			FROM _missing_leaders;

			CREATE INDEX IF NOT EXISTS idx_unit_memberships_unit ON unit_memberships(unit_id);
			CREATE INDEX IF NOT EXISTS idx_unit_memberships_user ON unit_memberships(user_id);
			CREATE INDEX IF NOT EXISTS idx_unit_memberships_role ON unit_memberships(role);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_unit_memberships_leader_unique
				ON unit_memberships(unit_id) WHERE role = 'leader';

			DROP TABLE _memberships_backup;
			DROP TABLE _missing_leaders;
		`
	},
	{
		id: 26,
		name: 'game_statistics',
		up: `
			-- Unit-focused game statistics. Seasons group published game results;
			-- at most one season is active at a time (partial unique index).
			CREATE TABLE IF NOT EXISTS seasons (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				name TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'closed')),
				starts_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				ends_at DATETIME,
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				created_by_steamid64 TEXT
			);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_seasons_one_active
				ON seasons(status) WHERE status = 'active';

			-- One uploaded snapshot per mission episode. snapshot_json is the raw
			-- "ll-stats/1" file from the game server (kept verbatim so scores can
			-- be recomputed retroactively); mapping_json freezes the GUID->unit
			-- decisions made at upload so later membership changes never rewrite
			-- history. snapshot_hash rejects accidental duplicate uploads.
			-- "Frozen" means MEMBERSHIP churn doesn't rewrite scores; DELETING a
			-- mission/unit still cascades its stats away, matching how every other
			-- table treats a deleted mission/unit as gone everywhere (deletion is
			-- rare and admin-only; there is no soft-delete anywhere on the site).
			CREATE TABLE IF NOT EXISTS game_stats (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				mission_id INTEGER NOT NULL,
				episode_number INTEGER NOT NULL DEFAULT 1 CHECK(episode_number >= 1),
				season_id INTEGER,
				status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'published')),
				snapshot_json TEXT NOT NULL,
				snapshot_hash TEXT NOT NULL,
				config_json TEXT NOT NULL DEFAULT '{}',
				mapping_json TEXT NOT NULL DEFAULT '{}',
				winner_side TEXT NOT NULL DEFAULT '',
				mission_name TEXT NOT NULL DEFAULT '',
				played_at TEXT NOT NULL DEFAULT '',
				created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				uploaded_by_steamid64 TEXT,
				published_at DATETIME,
				published_by_steamid64 TEXT,
				UNIQUE(mission_id, episode_number),
				FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE,
				FOREIGN KEY (season_id) REFERENCES seasons(id)
			);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_game_stats_hash ON game_stats(snapshot_hash);
			CREATE INDEX IF NOT EXISTS idx_game_stats_season ON game_stats(season_id);
			CREATE INDEX IF NOT EXISTS idx_game_stats_status ON game_stats(status);

			-- Computed per-unit results, frozen at publish. Keyed per side too:
			-- a unit somehow fielding players on both sides in one game gets one
			-- clean row per side instead of corrupt totals.
			CREATE TABLE IF NOT EXISTS game_stats_unit_scores (
				game_stats_id INTEGER NOT NULL,
				unit_id INTEGER NOT NULL,
				side TEXT NOT NULL,
				kills INTEGER NOT NULL DEFAULT 0,
				zone_kills INTEGER NOT NULL DEFAULT 0,
				ai_kills INTEGER NOT NULL DEFAULT 0,
				teamkills INTEGER NOT NULL DEFAULT 0,
				deaths INTEGER NOT NULL DEFAULT 0,
				survivors INTEGER NOT NULL DEFAULT 0,
				participants INTEGER NOT NULL DEFAULT 0,
				occupancy_pct REAL,
				key_target_points REAL NOT NULL DEFAULT 0,
				task_points REAL NOT NULL DEFAULT 0,
				base_points REAL NOT NULL DEFAULT 0,
				multiplier REAL NOT NULL DEFAULT 1,
				final_points REAL NOT NULL DEFAULT 0,
				is_commander INTEGER NOT NULL DEFAULT 0 CHECK(is_commander IN (0, 1)),
				is_winner_side INTEGER NOT NULL DEFAULT 0 CHECK(is_winner_side IN (0, 1)),
				PRIMARY KEY (game_stats_id, unit_id, side),
				FOREIGN KEY (game_stats_id) REFERENCES game_stats(id) ON DELETE CASCADE,
				FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE
			);
			CREATE INDEX IF NOT EXISTS idx_game_stats_unit_scores_unit ON game_stats_unit_scores(unit_id);
		`
	},
	{
		id: 27,
		name: 'unify_objective_points',
		// Operator decision: zone objectives and key targets are ONE task economy.
		// Single objective_points bucket; the old split columns are dropped.
		up: `
			ALTER TABLE game_stats_unit_scores ADD COLUMN objective_points REAL NOT NULL DEFAULT 0;
			UPDATE game_stats_unit_scores SET objective_points = key_target_points + task_points;
			ALTER TABLE game_stats_unit_scores DROP COLUMN key_target_points;
			ALTER TABLE game_stats_unit_scores DROP COLUMN task_points;
		`
	},
	{
		id: 28,
		name: 'stats_settings',
		up: `
			-- Admin toggle hiding the statistics teaser on the MAIN PAGE (used
			-- while testing on the live site). /stats and the gameserver API
			-- endpoints ignore it.
			CREATE TABLE IF NOT EXISTS stats_settings (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				hidden INTEGER NOT NULL DEFAULT 0
			);
			INSERT OR IGNORE INTO stats_settings (id, hidden) VALUES (1, 0);
		`
	},
	{
		id: 29,
		name: 'replays',
		up: `
			-- Files received over ll-upload/1 from the game hosts. A file is named by
			-- the SHA-256 of its uncompressed content and kept in object storage as
			-- the gzip stream the host sent, so it can be served without re-encoding.
			-- header_json holds a segment's header lines for listing without a download.
			CREATE TABLE IF NOT EXISTS replay_files (
				sha256 TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK(kind IN ('segment', 'identity', 'stats')),
				server_id TEXT NOT NULL,
				session TEXT NOT NULL,
				name TEXT NOT NULL,
				size INTEGER NOT NULL,
				encoded_size INTEGER NOT NULL,
				encoded_sha256 TEXT NOT NULL,
				storage_key TEXT NOT NULL,
				header_json TEXT,
				committed_at DATETIME DEFAULT CURRENT_TIMESTAMP
			);
			CREATE INDEX IF NOT EXISTS idx_replay_files_session ON replay_files(session);

			-- A game a host reported over. A host posts again whenever the game's file
			-- set changes (newer statistics, a segment after a resume); the latest post
			-- replaces the set. segments_json lists segment identities in order.
			CREATE TABLE IF NOT EXISTS replay_games (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				server_id TEXT NOT NULL,
				session TEXT NOT NULL,
				over TEXT NOT NULL CHECK(over IN ('stopped', 'abandoned')),
				segments_json TEXT NOT NULL,
				identity_sha256 TEXT,
				stats_sha256 TEXT,
				post_count INTEGER NOT NULL DEFAULT 1,
				first_posted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				last_posted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				UNIQUE(server_id, session)
			);
		`
	},
	{
		id: 30,
		name: 'replay_publication',
		up: `
			-- An admin links a received game to the mission episode it was, then
			-- publishes it; only published games are ever served to viewers.
			-- announced_at keeps a re-publish from posting to Discord twice.
			ALTER TABLE replay_games ADD COLUMN mission_id INTEGER REFERENCES missions(id) ON DELETE SET NULL;
			ALTER TABLE replay_games ADD COLUMN episode_number INTEGER;
			ALTER TABLE replay_games ADD COLUMN published_at DATETIME;
			ALTER TABLE replay_games ADD COLUMN published_by_steamid64 TEXT;
			ALTER TABLE replay_games ADD COLUMN announced_at DATETIME;
			CREATE INDEX IF NOT EXISTS idx_replay_games_published ON replay_games(published_at);

			-- The map drawn under a replay, per recorded world: the relief raster
			-- (WebP) and the vector geometry (.topo) exported from Workbench. Several
			-- mission worlds on one terrain share the same stored files.
			CREATE TABLE IF NOT EXISTS replay_maps (
				world TEXT PRIMARY KEY,
				relief_sha256 TEXT,
				topo_sha256 TEXT,
				updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
				updated_by_steamid64 TEXT
			);
		`
	},
	{
		id: 31,
		name: 'replay_game_players',
		up: `
			-- Who played each published game, so the replay list can find a game by its
			-- players: one row per name the game displayed for a player (player_ref is
			-- the recording's player number), with the identity GUID from the game's
			-- identity file, which matches users.arma_guid. identity_guid is null for a
			-- player whose identity the server never learned. Rebuilt on every publish.
			CREATE TABLE IF NOT EXISTS replay_game_players (
				game_id INTEGER NOT NULL REFERENCES replay_games(id) ON DELETE CASCADE,
				player_ref INTEGER NOT NULL,
				identity_guid TEXT,
				name TEXT NOT NULL,
				PRIMARY KEY (game_id, player_ref, name)
			);
		`
	},
	// 32 is held by another branch; ids are applied by value, so the gap is harmless.
	{
		id: 33,
		name: 'gameserver_links',
		up: `
			-- Game servers on ll-verify/1. Times are Unix seconds by the site's clock, except
			-- last_report_ts, which is the server's own. The counters since an alert condition
			-- last closed are what reopens it.
			CREATE TABLE IF NOT EXISTS gameserver_links (
				server TEXT PRIMARY KEY,
				last_report_ts INTEGER,
				last_report_at INTEGER,
				last_version TEXT,
				last_counts TEXT,
				report_streak INTEGER NOT NULL DEFAULT 0,
				clean_streak INTEGER NOT NULL DEFAULT 0,
				memory_answers INTEGER NOT NULL DEFAULT 0,
				refused_bad_signature INTEGER NOT NULL DEFAULT 0,
				refused_clock_skew INTEGER NOT NULL DEFAULT 0,
				refused_last_at INTEGER
			);

			-- Switched by conditional updates, so two containers checking during a deploy
			-- never post the same alert twice.
			CREATE TABLE IF NOT EXISTS gameserver_link_alerts (
				server TEXT NOT NULL,
				kind TEXT NOT NULL CHECK(kind IN ('silent', 'memory', 'refused')),
				open INTEGER NOT NULL DEFAULT 0,
				alerted INTEGER NOT NULL DEFAULT 0,
				opened_at INTEGER,
				closed_at INTEGER,
				last_alert_at INTEGER,
				PRIMARY KEY (server, kind)
			);

			-- Silence counts only while the site was running the check to notice it.
			CREATE TABLE IF NOT EXISTS gameserver_link_checker (
				id INTEGER PRIMARY KEY CHECK(id = 1),
				last_run_at INTEGER NOT NULL,
				watching_since INTEGER NOT NULL
			);
		`
	}
];
