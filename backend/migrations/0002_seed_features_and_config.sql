-- Seed default CommitCraft feature definitions and configurable system limits

INSERT OR IGNORE INTO features (id, slug, name, description, is_free, is_active, config_json) VALUES
  ('feat_basic_github', 'basic_github_connection', 'GitHub Connection & Repository Sync', 'Connect GitHub via OAuth/App, list repositories, select branches, and publish immediately.', 1, 1, '{"included":true}'),
  ('feat_basic_scheduler', 'basic_file_scheduler', 'Basic File Scheduler', 'Schedule up to 10 pending file publishing jobs with timezone control.', 1, 1, '{"max_pending_jobs":10}'),
  ('feat_bulk_scheduling', 'bulk_scheduling', 'Bulk Smart File Scheduler', 'Schedule entire project folders with unlimited pending file jobs and folder-wise commit automation.', 0, 1, '{"max_pending_jobs":500,"allow_folder_bundles":true}'),
  ('feat_smart_timeline', 'advanced_smart_timeline', 'Advanced Smart Timeline', 'Compare multi-version code uploads with full side-by-side diffing and sequential scheduled checkpoints.', 0, 1, '{"max_versions_per_timeline":50}'),
  ('feat_extended_uploads', 'extended_upload_limits', 'Extended Upload Limits', 'Increase upload limits up to 15 MB per file, 100 MB per project, and 500 files per project.', 0, 1, '{"max_file_bytes":15728640,"max_project_bytes":104857600,"max_files":500}'),
  ('feat_pro_bundle', 'commitcraft_pro_unlock', 'CommitCraft Pro All-Access', 'Unlocks Bulk Smart File Scheduler, Advanced Smart Timeline, Extended Upload Limits, and priority scheduling.', 0, 1, '{"unlocks":["bulk_scheduling","advanced_smart_timeline","extended_upload_limits"]}');

INSERT OR IGNORE INTO system_config (key, value) VALUES
  ('max_file_size_bytes', '5242880'),
  ('max_project_size_bytes', '26214400'),
  ('max_files_per_project', '200'),
  ('max_concurrent_jobs_per_user', '4'),
  ('free_max_pending_jobs', '10'),
  ('retention_hours_published', '72'),
  ('retention_hours_expired_draft', '168'),
  ('support_email_placeholder', 'support-placeholder@commitcraft.in');
