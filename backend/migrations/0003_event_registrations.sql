CREATE TABLE event_registrations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event TEXT NOT NULL CHECK (event IN ('vgc', 'tcg')),
  PRIMARY KEY (user_id, event)
);

CREATE INDEX event_registrations_event ON event_registrations(event);
