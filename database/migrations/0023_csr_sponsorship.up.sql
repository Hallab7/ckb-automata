CREATE TABLE csr_sponsorships (
    job_id varchar(66) PRIMARY KEY CHECK (job_id ~ '^0x[0-9a-f]{64}$'),
    payment_key varchar(84) NOT NULL UNIQUE CHECK (payment_key ~ '^0x434b41310[12][0-9a-f]{72}$'),
    tx_hash varchar(66) NOT NULL UNIQUE CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
    signed_tx text NOT NULL CHECK (signed_tx ~ '^0x([0-9a-f]{2})+$'),
    job_data text NOT NULL CHECK (job_data ~ '^0x([0-9a-f]{2})+$'),
    reserved_capacity numeric(20,0) NOT NULL CHECK (reserved_capacity > 0),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'funded', 'settled', 'rejected')),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX csr_sponsorships_single_pending_idx ON csr_sponsorships (state)
    WHERE state = 'pending';
CREATE INDEX csr_sponsorships_state_idx ON csr_sponsorships (state, created_at);
