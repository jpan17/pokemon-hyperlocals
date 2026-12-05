ALTER TABLE users ADD COLUMN rsvp TEXT CHECK (rsvp IN ('yes', 'maybe', 'no'));
