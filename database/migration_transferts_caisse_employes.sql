CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
-- Transferts de caisse entre employés : demandes, acceptation/refus et mouvements équilibrés.
CREATE TABLE IF NOT EXISTS transferts_caisse_employes (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  demandeur_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  destinataire_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type_demande VARCHAR(12) NOT NULL CHECK (type_demande IN ('retrait','ajout')),
  montant NUMERIC(12,2) NOT NULL CHECK (montant > 0),
  commentaire TEXT NOT NULL,
  statut VARCHAR(12) NOT NULL DEFAULT 'en_attente' CHECK (statut IN ('en_attente','approuvee','refusee')),
  date_operation DATE NOT NULL DEFAULT CURRENT_DATE,
  traite_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (demandeur_id <> destinataire_id)
);
CREATE INDEX IF NOT EXISTS idx_transferts_caisse_dest_statut ON transferts_caisse_employes(destinataire_id,statut,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transferts_caisse_demandeur ON transferts_caisse_employes(demandeur_id,created_at DESC);
