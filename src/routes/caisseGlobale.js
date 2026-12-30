const db = require('../config/db');

/**
 * Argent qui circule en caisse mais n'appartient à AUCUN compte principal actif :
 * opérations enregistrées sous le compte du patron, d'un compte rattaché ou d'un employé désactivé,
 * et ventes attribuées à un tel compte.
 *
 * Le rapport compte tout l'argent de la plateforme ; sans cette part, la « caisse totale » du tableau de bord
 * (somme des seuls comptes principaux) et la « caisse restante » du rapport ne pouvaient pas coïncider.
 */
async function caisseHorsComptesPrincipaux() {
  const r = await db.query(`
    WITH principaux AS (
      SELECT id FROM users WHERE role='employee' AND actif=TRUE AND rattache_a_id IS NULL
    )
    SELECT
      (SELECT COALESCE(SUM(montant_recu),0) FROM clients_vente
        WHERE caisse_attribution_id IS NULL OR caisse_attribution_id NOT IN (SELECT id FROM principaux)) AS ventes,
      (SELECT COALESCE(SUM(montant),0) FROM mouvements_caisse
        WHERE statut='approuvee' AND type='ajout' AND employe_id NOT IN (SELECT id FROM principaux)) AS ajouts,
      (SELECT COALESCE(SUM(montant),0) FROM mouvements_caisse
        WHERE statut='approuvee' AND type='retrait' AND employe_id NOT IN (SELECT id FROM principaux)) AS retraits,
      (SELECT COALESCE(SUM(montant),0) FROM encaissements
        WHERE statut='approuvee' AND employe_id NOT IN (SELECT id FROM principaux)) AS versements`);
  const x = r.rows[0];
  const ventes = Number(x.ventes); const ajouts = Number(x.ajouts);
  const retraits = Number(x.retraits); const versements = Number(x.versements);
  return { ventes, ajouts, retraits, versements, solde: ventes + ajouts - retraits - versements };
}

module.exports = { caisseHorsComptesPrincipaux };
