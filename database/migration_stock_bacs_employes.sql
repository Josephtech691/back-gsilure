-- Stock privé et périodes de dashboard propres à chaque employé
CREATE TABLE IF NOT EXISTS stocks_employe (
 id BIGSERIAL PRIMARY KEY, employe_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 date_depot DATE NOT NULL DEFAULT CURRENT_DATE, quantite_kg NUMERIC(12,3) NOT NULL CHECK(quantite_kg>0),
 prix_par_kg NUMERIC(12,2) NOT NULL DEFAULT 2500, type_stock TEXT NOT NULL,
 poids_categorie TEXT, bac_numero INTEGER CHECK(bac_numero BETWEEN 1 AND 7), note TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mouvements_stock_employe (
 id BIGSERIAL PRIMARY KEY, employe_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 type TEXT NOT NULL CHECK(type IN ('retrait','perte')), quantite_kg NUMERIC(12,3) NOT NULL CHECK(quantite_kg>0),
 bac_numero INTEGER CHECK(bac_numero BETWEEN 1 AND 7), type_stock TEXT, poids_categorie TEXT,
 date_mouvement DATE NOT NULL DEFAULT CURRENT_DATE, commentaire TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS prix_stock_employe (
 id BIGSERIAL PRIMARY KEY, employe_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 type_stock TEXT NOT NULL, poids_categorie TEXT NOT NULL DEFAULT '', prix_par_kg NUMERIC(12,2) NOT NULL CHECK(prix_par_kg>0),
 updated_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE(employe_id,type_stock,poids_categorie)
);
CREATE TABLE IF NOT EXISTS periodes_dashboard_employe (
 id BIGSERIAL PRIMARY KEY, employe_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 date_debut DATE NOT NULL, date_fin DATE, commentaire TEXT, stock_depart_kg NUMERIC DEFAULT 0, caisse_depart NUMERIC DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS dashboard_periode_config_employe (
 employe_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, periode_active BOOLEAN NOT NULL DEFAULT FALSE,
 periode_id BIGINT REFERENCES periodes_dashboard_employe(id) ON DELETE SET NULL, updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Éliminer les doublons créés par l'ancien UNIQUE qui autorisait plusieurs NULL,
-- en gardant la dernière valeur de prix avant de normaliser la catégorie vide.
DELETE FROM prix_stock_employe a USING prix_stock_employe b
WHERE a.employe_id=b.employe_id AND a.type_stock=b.type_stock
  AND COALESCE(a.poids_categorie,'')=COALESCE(b.poids_categorie,'')
  AND a.id < b.id;
UPDATE prix_stock_employe SET poids_categorie='' WHERE poids_categorie IS NULL;
ALTER TABLE prix_stock_employe ALTER COLUMN poids_categorie SET DEFAULT '';
ALTER TABLE prix_stock_employe ALTER COLUMN poids_categorie SET NOT NULL;
