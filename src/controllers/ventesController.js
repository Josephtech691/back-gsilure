const db = require('../config/db');
const { validate: isUuid } = require('uuid');
const { getConfig: getPeriodeConfig } = require('./periodeController');
const { BAC_CTE, assurerTableTransferts } = require('./stockController');
const { caisseHorsComptesPrincipaux } = require('../utils/caisseGlobale');
const PRIX_KG = 2500;

const today = () => new Date().toISOString().split('T')[0];
// Normalise une date (objet Date renvoyé par pg pour un champ DATE, ou texte) en 'YYYY-MM-DD'.
// pg crée les Date à minuit en heure locale : on lit donc les composantes locales (pas toISOString).
const versDateStr = (date) => {
  if (date instanceof Date) {
    const p = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
  }
  return String(date).slice(0, 10);
};
const dateDans45Jours = (date) => {
  const d = new Date(`${versDateStr(date)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  const limite = new Date(`${today()}T00:00:00Z`);
  limite.setUTCDate(limite.getUTCDate() - 45);
  return d >= limite && d <= new Date(`${today()}T23:59:59Z`);
};

function calculerTotaux(clients) {
  return clients.reduce((acc, c) => ({
    total_kg: acc.total_kg + parseFloat(c.kg_achetes || 0),
    total_recu: acc.total_recu + parseFloat(c.montant_recu || 0),
    valeur_theorique: acc.valeur_theorique + parseFloat(c.kg_achetes || 0) * PRIX_KG,
  }), { total_kg: 0, total_recu: 0, valeur_theorique: 0 });
}

async function estModificationAutorisee(journeeId) {
  const r = await db.query(
    `SELECT id FROM demandes WHERE ref_id = $1 AND type = 'modification_journee'
     AND statut = 'approuvee' AND expire_at > NOW()`,
    [journeeId]
  );
  return r.rows.length > 0;
}

// ─── JOURNÉES ───────────────────────────────────────────────
const ORDRE_CHRONO = 'cv.heure_approx ASC NULLS LAST, cv.created_at ASC NULLS LAST, cv.id ASC';

const getOuCreerJournee = async (req, res) => {
  const { date, employe_id } = req.query;
  const dateVente = date || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateVente)))
    return res.status(400).json({ message: 'Date invalide.' });
  const estEmploye = req.user.role !== 'admin';
  const empId = estEmploye ? req.user.id : (employe_id || req.user.id);
  const isToday = dateVente === today();

  try {
    let result = await db.query(
      'SELECT * FROM ventes_journees WHERE employe_id = $1 AND date_vente = $2',
      [empId, dateVente]
    );

    // Une journée passée sans vente personnelle reste consultable par un employé
    // (ventes de ses collègues) ; on ne la crée jamais pour lui.
    if (!result.rows.length && (isToday || !estEmploye)) {
      result = await db.query(
        'INSERT INTO ventes_journees (employe_id, date_vente) VALUES ($1,$2) RETURNING *',
        [empId, dateVente]
      );
    }
    const journee = result.rows[0] || null;

    let clients;
    if (estEmploye) {
      // Tous les employés voient toutes les ventes de la journée, quel que soit le vendeur.
      // La modification reste réservée au propriétaire de la vente (contrôlée aussi côté serveur).
      clients = await db.query(
        `SELECT cv.*, vj.employe_id AS vente_employe_id,
                u.nom || ' ' || u.prenom AS vente_employe_nom
         FROM clients_vente cv
         JOIN ventes_journees vj ON vj.id = cv.journee_id
         JOIN users u ON u.id = vj.employe_id
         WHERE vj.date_vente = $1
         ORDER BY ${ORDRE_CHRONO}`,
        [dateVente]
      );
      if (!journee && !clients.rows.length)
        return res.status(404).json({ message: 'Aucune journée pour cette date.' });
    } else {
      clients = await db.query(
        `SELECT cv.*, vj.employe_id AS vente_employe_id,
                u.nom || ' ' || u.prenom AS vente_employe_nom
         FROM clients_vente cv JOIN ventes_journees vj ON vj.id = cv.journee_id
         JOIN users u ON u.id = vj.employe_id WHERE cv.journee_id = $1
         ORDER BY ${ORDRE_CHRONO}`,
        [journee.id]
      );
    }
    const employe = await db.query(
      'SELECT id, nom, prenom, photo_url FROM users WHERE id = $1', [empId]
    );
    const modifAutorisee = !journee ? false : (!isToday ? await estModificationAutorisee(journee.id) : true);

    res.json({
      journee: journee ? { ...journee, modification_autorisee: modifAutorisee } : null,
      clients: clients.rows.map((c, i) => ({ ...c, numero_client_global: i + 1 })),
      employe: employe.rows[0],
      visibilite: estEmploye ? 'toutes_ventes' : 'journee',
      totaux: calculerTotaux(clients.rows),
      totaux_personnels: calculerTotaux(clients.rows.filter(c => c.vente_employe_id === empId)),
    });
  } catch (err) {
    console.error('getOuCreerJournee:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── CLIENTS ────────────────────────────────────────────────
const ajouterClient = async (req, res) => {
  const { journeeId } = req.params;
  const { kg_achetes, montant_recu, heure_approx, commentaire, type_stock, poids_categorie, poids_categories, client_nom, bacs_selectionnes } = req.body;

  if (!kg_achetes || isNaN(kg_achetes) || Number(kg_achetes) <= 0)
    return res.status(400).json({ message: 'Kg achetés invalide.' });
  if (montant_recu === undefined || montant_recu === null || isNaN(montant_recu))
    return res.status(400).json({ message: 'Montant reçu invalide.' });

  const nomClient = (client_nom || '').trim().toUpperCase() || 'INCONNU';
  const poidsSelectionnes = Array.isArray(poids_categories) ? [...new Set(poids_categories)].slice(0, 3) : (poids_categorie ? [poids_categorie] : []);
  if (Array.isArray(poids_categories) && poids_categories.length > 3)
    return res.status(400).json({ message: 'Vous pouvez sélectionner au maximum 3 catégories de poids.' });
  const bacs = Array.isArray(bacs_selectionnes) ? [...new Set(bacs_selectionnes.map(Number))] : [];
  if (bacs.length < 1 || bacs.length > 3 || bacs.some(n => !Number.isInteger(n) || n < 1 || n > 7))
    return res.status(400).json({ message: 'Sélectionnez entre 1 et 3 bacs valides.' });
  const kgTotal = Number(kg_achetes);
  const ratios = bacs.length === 1 ? [1] : bacs.length === 2 ? [0.75, 0.25] : [0.50, 0.30, 0.20];
  const bacsRepartition = bacs.map((bac_numero, index) => ({
    bac_numero, pourcentage: ratios[index] * 100,
    quantite_kg: Math.round(kgTotal * ratios[index] * 100) / 100
  }));
  if (bacsRepartition.length > 1) {
    const sommeAvantDernier = bacsRepartition.slice(0, -1).reduce((s, b) => s + b.quantite_kg, 0);
    bacsRepartition[bacsRepartition.length - 1].quantite_kg = Math.round((kgTotal - sommeAvantDernier) * 100) / 100;
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const journee = await client.query('SELECT * FROM ventes_journees WHERE id = $1', [journeeId]);
    if (!journee.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Journée non trouvée.' });
    }

    const j = journee.rows[0];
    const dateVenteStr = j.date_vente instanceof Date
      ? j.date_vente.toISOString().split('T')[0]
      : String(j.date_vente).split('T')[0];
    const isToday = dateVenteStr === today();

    if (req.user.role === 'admin' && !dateDans45Jours(dateVenteStr)) {
      const code = req.headers['x-developer-code'];
      if (String(code || '') !== String(process.env.DEVELOPER_OVERRIDE_CODE || '52647')) {
        await client.query('ROLLBACK');
        return res.status(403).json({ message: 'Code développeur requis pour modifier une journée de plus de 45 jours.' });
      }
    }

    if (req.user.role === 'employee') {
      if (j.employe_id !== req.user.id) {
        await client.query('ROLLBACK');
        return res.status(403).json({ message: 'Accès refusé.' });
      }
      if (!dateDans45Jours(dateVenteStr)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ message: 'Les demandes de modification sont limitées aux 45 derniers jours.' });
      }
      if (!isToday) {
        const autorisee = await estModificationAutorisee(journeeId);
        if (!autorisee) {
          await client.query('ROLLBACK');
          return res.status(403).json({ message: 'Journée passée. Demandez une autorisation de modification.' });
        }
      }
    }

    const maxNum = await client.query(
      'SELECT COALESCE(MAX(numero_client), 0) AS max FROM clients_vente WHERE journee_id = $1',
      [journeeId]
    );
    const numeroClient = maxNum.rows[0].max + 1;
    const heure = heure_approx || new Date().toTimeString().slice(0, 8);

    const newClient = await client.query(
      `INSERT INTO clients_vente
         (journee_id, numero_client, kg_achetes, montant_recu, heure_approx, commentaire, type_stock, poids_categorie, poids_categories, client_nom, bacs_repartition, caisse_attribution_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,
         (SELECT COALESCE(rattache_a_id, id) FROM users WHERE id = $12)) RETURNING *`,
      [journeeId, numeroClient, kg_achetes, montant_recu, heure,
       commentaire || null, type_stock || null, poidsSelectionnes[0] || null, poidsSelectionnes, nomClient, JSON.stringify(bacsRepartition), j.employe_id]
    );

    await client.query('COMMIT');
    res.status(201).json({ client: newClient.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('ajouterClient:', { message: err.message, code: err.code, detail: err.detail, hint: err.hint, stack: err.stack });
    res.status(500).json({
      message: 'Erreur serveur lors de l’enregistrement de la vente.',
      erreur: { message: err.message || 'Erreur inconnue', code: err.code || null, detail: err.detail || null, hint: err.hint || null }
    });
  } finally { client.release(); }
};

const modifierClient = async (req, res) => {
  const { clientId } = req.params;
  const { kg_achetes, montant_recu, heure_approx, commentaire, type_stock, poids_categorie, poids_categories, client_nom } = req.body;
  const poidsSelectionnes = Array.isArray(poids_categories) ? [...new Set(poids_categories)].slice(0, 3) : null;
  if (Array.isArray(poids_categories) && poids_categories.length > 3)
    return res.status(400).json({ message: 'Vous pouvez sélectionner au maximum 3 catégories de poids.' });

  try {
    const existing = await db.query(
      `SELECT cv.*, vj.employe_id, vj.date_vente FROM clients_vente cv
       JOIN ventes_journees vj ON cv.journee_id = vj.id WHERE cv.id = $1`,
      [clientId]
    );
    if (!existing.rows.length) return res.status(404).json({ message: 'Client non trouvé.' });

    const row = existing.rows[0];
    const dateStr = row.date_vente instanceof Date
      ? row.date_vente.toISOString().split('T')[0]
      : String(row.date_vente).split('T')[0];
    const isToday = dateStr === today();

    if (req.user.role === 'admin' && !dateDans45Jours(dateStr)) {
      const code = req.headers['x-developer-code'];
      if (String(code || '') !== String(process.env.DEVELOPER_OVERRIDE_CODE || '52647'))
        return res.status(403).json({ message: 'Code développeur requis pour modifier une journée de plus de 45 jours.' });
    }

    if (req.user.role === 'employee') {
      if (row.employe_id !== req.user.id) return res.status(403).json({ message: 'Accès refusé.' });
      if (!dateDans45Jours(dateStr)) return res.status(403).json({ message: 'Modification impossible : seules les données des 45 derniers jours sont accessibles.' });
      if (!isToday && !(await estModificationAutorisee(row.journee_id)))
        return res.status(403).json({ message: 'Journée verrouillée.' });
    }

    // Si les kg changent, la répartition par bac est recalculée (mêmes pourcentages) pour rester cohérente avec le stock.
    let nouvelleRepartition = null;
    const nouveauxKg = kg_achetes !== undefined && kg_achetes !== null && kg_achetes !== '' ? Number(kg_achetes) : null;
    const ancienneRep = Array.isArray(row.bacs_repartition) ? row.bacs_repartition : [];
    if (nouveauxKg && nouveauxKg > 0 && ancienneRep.length > 0) {
      const somme = ancienneRep.reduce((a, b) => a + Number(b.quantite_kg || 0), 0);
      if (Math.abs(somme - nouveauxKg) > 0.005) {
        nouvelleRepartition = ancienneRep.map(b => ({
          ...b,
          quantite_kg: somme > 0 ? Math.round(Number(b.quantite_kg || 0) / somme * nouveauxKg * 100) / 100 : 0
        }));
        const avantDernier = nouvelleRepartition.slice(0, -1).reduce((a, b) => a + b.quantite_kg, 0);
        nouvelleRepartition[nouvelleRepartition.length - 1].quantite_kg = Math.round((nouveauxKg - avantDernier) * 100) / 100;
      }
    }

    const r = await db.query(
      `UPDATE clients_vente
       SET kg_achetes      = COALESCE($1, kg_achetes),
           bacs_repartition = COALESCE($10::jsonb, bacs_repartition),
           montant_recu    = COALESCE($2, montant_recu),
           heure_approx    = COALESCE($3, heure_approx),
           commentaire     = $4,
           type_stock      = COALESCE($5, type_stock),
           poids_categorie = COALESCE($6, poids_categorie),
           poids_categories = COALESCE($9, poids_categories),
           client_nom      = COALESCE($8, client_nom),
           updated_at      = NOW()
       WHERE id = $7 RETURNING *`,
      [kg_achetes ?? null, montant_recu ?? null, heure_approx ?? null,
       commentaire ?? row.commentaire, type_stock ?? null, poids_categorie ?? null, clientId,
       client_nom ? client_nom.trim().toUpperCase() : null, poidsSelectionnes,
       nouvelleRepartition ? JSON.stringify(nouvelleRepartition) : null]
    );
    res.json({ client: r.rows[0] });
  } catch (err) {
    console.error('modifierClient:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

const supprimerClient = async (req, res) => {
  const { clientId } = req.params;
  try {
    const existing = await db.query(
      `SELECT cv.*, vj.employe_id, vj.date_vente FROM clients_vente cv
       JOIN ventes_journees vj ON cv.journee_id = vj.id WHERE cv.id = $1`,
      [clientId]
    );
    if (!existing.rows.length) return res.status(404).json({ message: 'Client non trouvé.' });
    const row = existing.rows[0];
    const dateStr = row.date_vente instanceof Date
      ? row.date_vente.toISOString().split('T')[0]
      : String(row.date_vente).split('T')[0];
    const isToday = dateStr === today();

    if (req.user.role === 'admin' && !dateDans45Jours(dateStr)) {
      const code = req.headers['x-developer-code'];
      if (String(code || '') !== String(process.env.DEVELOPER_OVERRIDE_CODE || '52647'))
        return res.status(403).json({ message: 'Code développeur requis pour modifier une journée de plus de 45 jours.' });
    }
    if (req.user.role === 'employee') {
      if (row.employe_id !== req.user.id) return res.status(403).json({ message: 'Accès refusé.' });
      if (!dateDans45Jours(dateStr)) return res.status(403).json({ message: 'Modification impossible : seules les données des 45 derniers jours sont accessibles.' });
      if (!isToday && !(await estModificationAutorisee(row.journee_id)))
        return res.status(403).json({ message: 'Journée verrouillée.' });
    }
    await db.query('DELETE FROM clients_vente WHERE id = $1', [clientId]);
    res.json({ message: 'Client supprimé.' });
  } catch (err) {
    console.error('supprimerClient:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── ANNULATION RESTE ────────────────────────────────────────
const demanderAnnulationReste = async (req, res) => {
  const { clientId } = req.params;
  const { motif } = req.body;
  if (!motif?.trim()) return res.status(400).json({ message: 'Motif requis.' });

  try {
    const cv = await db.query(
      `SELECT cv.*, vj.employe_id FROM clients_vente cv
       JOIN ventes_journees vj ON cv.journee_id = vj.id WHERE cv.id = $1`,
      [clientId]
    );
    if (!cv.rows.length) return res.status(404).json({ message: 'Client non trouvé.' });
    if (cv.rows[0].employe_id !== req.user.id && req.user.role !== 'admin')
      return res.status(403).json({ message: 'Accès refusé.' });

    const reste = parseFloat(cv.rows[0].kg_achetes) * PRIX_KG - parseFloat(cv.rows[0].montant_recu);
    if (reste <= 0) return res.status(400).json({ message: 'Pas de reste à annuler.' });

    await db.query(
      `UPDATE clients_vente SET reste_annule_statut = 'en_attente', reste_annule_motif = $1 WHERE id = $2`,
      [motif.trim(), clientId]
    );

    const r = await db.query(
      `INSERT INTO demandes (employe_id, type, ref_id, ref_table, motif, meta)
       VALUES ($1, 'annulation_reste', $2, 'clients_vente', $3, $4) RETURNING *`,
      [req.user.id, clientId, motif.trim(), JSON.stringify({ reste, client_numero: cv.rows[0].numero_client })]
    );

    res.status(201).json({ message: "Demande d'annulation envoyée.", demande: r.rows[0] });
  } catch (err) {
    console.error('demanderAnnulationReste:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── MOUVEMENTS CAISSE ───────────────────────────────────────
const creerMouvementCaisse = async (req, res) => {
  const { type, montant, commentaire, mois, date_mouvement } = req.body;
  const rattachement = await db.query('SELECT rattache_a_id FROM users WHERE id = $1', [req.user.id]);
  if (rattachement.rows[0]?.rattache_a_id) return res.status(403).json({ message: 'Cet employé est rattaché à un compte principal et ne possède pas de caisse.' });
  if (!['ajout', 'retrait'].includes(type)) return res.status(400).json({ message: 'Type invalide.' });
  if (!montant || isNaN(montant) || Number(montant) <= 0) return res.status(400).json({ message: 'Montant invalide.' });
  if (!commentaire?.trim()) return res.status(400).json({ message: 'Commentaire requis.' });

  try {
    const dMouvement = date_mouvement || new Date().toISOString().split('T')[0];
    const moisCible = mois || dMouvement.slice(0, 7);
    const mc = await db.query(
      `INSERT INTO mouvements_caisse (employe_id, type, montant, commentaire, mois, date_mouvement)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.user.id, type, montant, commentaire.trim(), moisCible, dMouvement]
    );
    await db.query(
      `INSERT INTO demandes (employe_id, type, ref_id, ref_table, motif, meta)
       VALUES ($1, 'mouvement_caisse', $2, 'mouvements_caisse', $3, $4)`,
      [req.user.id, mc.rows[0].id, commentaire.trim(),
       JSON.stringify({ type_mouvement: type, montant, mois: moisCible })]
    );
    res.status(201).json({ message: 'Demande de mouvement soumise.', mouvement: mc.rows[0] });
  } catch (err) {
    console.error('creerMouvementCaisse:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

const creerEncaissement = async (req, res) => {
  const { montant, commentaire, mois, date_encaissement } = req.body;
  const rattachement = await db.query('SELECT rattache_a_id FROM users WHERE id = $1', [req.user.id]);
  if (rattachement.rows[0]?.rattache_a_id) return res.status(403).json({ message: 'Cet employé est rattaché à un compte principal et ne peut pas effectuer de versement.' });
  if (!montant || isNaN(montant) || Number(montant) <= 0) return res.status(400).json({ message: 'Montant invalide.' });

  try {
    const dEncaissement = date_encaissement || new Date().toISOString().split('T')[0];
    const moisCible = mois || dEncaissement.slice(0, 7);
    const enc = await db.query(
      `INSERT INTO encaissements (employe_id, montant, commentaire, mois, date_encaissement)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.user.id, montant, commentaire?.trim() || null, moisCible, dEncaissement]
    );
    await db.query(
      `INSERT INTO demandes (employe_id, type, ref_id, ref_table, motif, meta)
       VALUES ($1, 'encaissement', $2, 'encaissements', $3, $4)`,
      [req.user.id, enc.rows[0].id,
       commentaire?.trim() || `Versement de ${parseFloat(montant).toLocaleString('fr')} FCFA`,
       JSON.stringify({ montant, mois: moisCible, commentaire: commentaire?.trim() || null })]
    );
    res.status(201).json({ message: 'Encaissement soumis.', encaissement: enc.rows[0] });
  } catch (err) {
    console.error('creerEncaissement:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── GRAPHIQUE EMPLOYÉ ───────────────────────────────────────
const graphiqueEmploye = async (req, res) => {
  const { mois, annee: anneeQuery, date_debut: dateDebutQuery, date_fin: dateFinQuery } = req.query;
  const empId = req.user.role === 'admin' ? req.query.employe_id : (req.user.rattache_a_id || req.user.id);
  const compteRattache = req.user.role === 'employee' && Boolean(req.user.rattache_a_id);
  if (!empId) return res.status(400).json({ message: 'employe_id requis.' });

  const moisFiltre = mois || new Date().toISOString().slice(0, 7);
  const [anneeMois, moisNum] = moisFiltre.split('-');
  // ✅ FIX : utiliser anneeFiltre partout, pas "annee"
  const anneeFiltre = anneeQuery || anneeMois;
  const dateRangeMode=Boolean(dateDebutQuery&&dateFinQuery&&dateDebutQuery<=dateFinQuery);
  const dateDebutParam=dateDebutQuery||`${moisFiltre}-01`;
  const dateFinParam=dateFinQuery||new Date(Number(anneeMois),Number(moisNum),0).toISOString().slice(0,10);

  try {
    // Ventes du mois
    const ventes = await db.query(`
      SELECT vj.date_vente::TEXT AS date,
             COALESCE(SUM(cv.kg_achetes), 0) AS kg_vendus,
             COALESCE(SUM(cv.montant_recu), 0) AS montant_encaisse,
             COUNT(cv.id) AS nb_clients
      FROM ventes_journees vj
      LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
      WHERE cv.caisse_attribution_id = $1
        AND ( ($2::boolean AND vj.date_vente BETWEEN $4::date AND $5::date) OR (NOT $2::boolean AND EXTRACT(YEAR FROM vj.date_vente) = $3 AND EXTRACT(MONTH FROM vj.date_vente) = $6) )
      GROUP BY vj.date_vente ORDER BY vj.date_vente`,
      // ✅ FIX : anneeFiltre à la place de annee
      [empId, dateRangeMode, anneeFiltre, dateDebutQuery||null, dateFinQuery||null, moisNum]
    );

    const mouvements = await db.query(
      `SELECT * FROM mouvements_caisse WHERE employe_id = $1 AND ($2::boolean AND date_mouvement BETWEEN $3::date AND $4::date OR NOT $2::boolean AND mois = $5) AND statut = 'approuvee'`,
      [empId, dateRangeMode, dateDebutParam, dateFinParam, moisFiltre]
    );

    const encaissements = await db.query(
      `SELECT * FROM encaissements WHERE employe_id = $1 AND ($2::boolean AND date_encaissement BETWEEN $3::date AND $4::date OR NOT $2::boolean AND mois = $5) AND statut = 'approuvee'`,
      [empId, dateRangeMode, dateDebutParam, dateFinParam, moisFiltre]
    );

    // Caisse cumulée (toute la durée)
    const cumulVentes = await db.query(
      `SELECT COALESCE(SUM(cv.montant_recu), 0) AS total
       FROM ventes_journees vj LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
       WHERE cv.caisse_attribution_id = $1`, [empId]
    );

    const cumulMouvements = await db.query(
      `SELECT type, COALESCE(SUM(montant), 0) AS total FROM mouvements_caisse
       WHERE employe_id = $1 AND statut = 'approuvee' GROUP BY type`, [empId]
    );

    const cumulEncaissements = await db.query(
      `SELECT COALESCE(SUM(montant), 0) AS total FROM encaissements
       WHERE employe_id = $1 AND statut = 'approuvee'`, [empId]
    );

    const cumulAjouts = parseFloat(cumulMouvements.rows.find(r => r.type === 'ajout')?.total || 0);
    const cumulRetraits = parseFloat(cumulMouvements.rows.find(r => r.type === 'retrait')?.total || 0);

    const enAttente = await db.query(
      `SELECT type, SUM(montant) AS total FROM mouvements_caisse
       WHERE employe_id = $1 AND ($2::boolean AND date_mouvement BETWEEN $3::date AND $4::date OR NOT $2::boolean AND mois = $5) AND statut = 'en_attente' GROUP BY type`,
      [empId, dateRangeMode, dateDebutParam, dateFinParam, moisFiltre]
    );

    const stock = await db.query(`
      SELECT type_stock, poids_categorie, bac_numero,
             SUM(quantite_kg) AS total_kg, MAX(prix_par_kg) AS prix
      FROM stocks GROUP BY type_stock, poids_categorie, bac_numero ORDER BY bac_numero`);

    const totalVendu = await db.query(`SELECT COALESCE(SUM(kg_achetes), 0) AS total FROM clients_vente`);
    const totalPerdu = await db.query(`SELECT COALESCE(SUM(kg_perdus), 0) AS total FROM pertes_stock`);
    // Les retraits physiques diminuent aussi le stock restant affiché aux employés.
    const totalRetire = await db.query(`SELECT COALESCE(SUM(quantite_kg), 0) AS total FROM retraits_stock`);

    // Kg vendus et kg restants par bac (même calcul que la page Stocks & Bacs de l'admin)
    await assurerTableTransferts();
    const bacsStock = await db.query(`${BAC_CTE} SELECT bac_numero, kg_entre, (kg_vendu_bac + kg_vendu_ancien) AS kg_vendu, kg_disponible_bac AS kg_restant FROM bac_final ORDER BY bac_numero`);

    const totaux = ventes.rows.reduce((acc, r) => ({
      kg_total: acc.kg_total + parseFloat(r.kg_vendus),
      montant_total: acc.montant_total + parseFloat(r.montant_encaisse),
      clients_total: acc.clients_total + parseInt(r.nb_clients),
    }), { kg_total: 0, montant_total: 0, clients_total: 0 });

    const ajouts = mouvements.rows.filter(m => m.type === 'ajout').reduce((s, m) => s + parseFloat(m.montant), 0);
    const retraits = mouvements.rows.filter(m => m.type === 'retrait').reduce((s, m) => s + parseFloat(m.montant), 0);
    const totalEnc = encaissements.rows.reduce((s, e) => s + parseFloat(e.montant), 0);

    const totalAnneeQ = await db.query(`
      SELECT COALESCE(SUM(cv.montant_recu), 0) AS total
      FROM ventes_journees vj LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
      WHERE cv.caisse_attribution_id = $1 AND EXTRACT(YEAR FROM vj.date_vente) = $2`,
      [empId, anneeFiltre]
    );

    res.json({
      donnees: ventes.rows,
      totaux_mois: { ...totaux, ajouts: compteRattache ? 0 : ajouts, retraits: compteRattache ? 0 : retraits, encaissements: compteRattache ? 0 : totalEnc },
      mouvements: compteRattache ? [] : mouvements.rows,
      encaissements: compteRattache ? [] : encaissements.rows,
      en_attente: compteRattache ? [] : enAttente.rows,
      stock_global: {
        par_type: stock.rows,
        total_kg_achete: stock.rows.reduce((s, r) => s + parseFloat(r.total_kg || 0), 0),
        total_kg_vendu: parseFloat(totalVendu.rows[0].total),
        total_kg_perdu: parseFloat(totalPerdu.rows[0].total),
        total_kg_retire: parseFloat(totalRetire.rows[0].total),
        bacs: bacsStock.rows.map(b => ({ bac_numero: Number(b.bac_numero), kg_entre: parseFloat(b.kg_entre), kg_vendu: parseFloat(b.kg_vendu), kg_restant: parseFloat(b.kg_restant) })),
        total_kg_restant: stock.rows.reduce((s,r) => s+parseFloat(r.total_kg||0), 0) - parseFloat(totalVendu.rows[0].total) - parseFloat(totalPerdu.rows[0].total) - parseFloat(totalRetire.rows[0].total),
      },
      caisse_cumulee: compteRattache ? { ventes: 0, ajouts: 0, retraits: 0, encaissements: 0 } : {
        ventes: parseFloat(cumulVentes.rows[0].total),
        ajouts: cumulAjouts,
        retraits: cumulRetraits,
        encaissements: parseFloat(cumulEncaissements.rows[0].total),
      },
      total_annee: parseFloat(totalAnneeQ.rows[0].total),
      annee: anneeFiltre,
      mois: moisFiltre, date_debut:dateRangeMode?dateDebutQuery:null, date_fin:dateRangeMode?dateFinQuery:null,
    });
  } catch (err) {
    console.error('graphiqueEmploye:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── DASHBOARD ADMIN ─────────────────────────────────────────
const dashboard = async (req, res) => {
  const { date, employe_id, mois, periode_id } = req.query;
  const dateFiltre = date || today();
  const moisFiltre = mois || dateFiltre.slice(0, 7);

  try {
    const config = await getPeriodeConfig();
    let periode = null;

    if (config.periode_active) {
      const id = periode_id || config.periode?.id;
      if (id && isUuid(String(id))) {
        const pr = await db.query('SELECT * FROM periodes_dashboard WHERE id = $1', [String(id)]);
        if (pr.rows.length) periode = pr.rows[0];
      }
      if (!periode) return res.status(400).json({ message: 'Aucune période valide sélectionnée.' });
    }

    const params = [dateFiltre];
    let empFilter = '';
    if (employe_id) { params.push(employe_id); empFilter = `AND cv.caisse_attribution_id = $${params.length}`; }

    const statsJour = await db.query(`
      SELECT u.id AS employe_id, u.nom || ' ' || u.prenom AS employe_nom,
             COALESCE(SUM(cv.kg_achetes), 0) AS kg_vendus_jour,
             COALESCE(SUM(cv.montant_recu), 0) AS ca_jour,
             COALESCE(SUM(cv.kg_achetes) * 2500, 0) AS valeur_theorique_jour,
             COUNT(cv.id) AS nb_clients
      FROM users u
      LEFT JOIN clients_vente cv ON cv.caisse_attribution_id = u.id AND cv.journee_id IN (SELECT id FROM ventes_journees WHERE date_vente = $1)
      WHERE u.role = 'employee' AND u.actif = TRUE AND u.rattache_a_id IS NULL ${empFilter}
      GROUP BY u.id, u.nom, u.prenom ORDER BY u.nom`, params);

    const totauxJour = statsJour.rows.reduce((acc, r) => ({
      kg_vendus: acc.kg_vendus + parseFloat(r.kg_vendus_jour),
      ca_total: acc.ca_total + parseFloat(r.ca_jour),
      nb_clients: acc.nb_clients + parseInt(r.nb_clients),
    }), { kg_vendus: 0, ca_total: 0, nb_clients: 0 });

    // La caisse principale reste cumulée comme avant. Les champs prefixed
    // "periode_" servent uniquement aux mini-données affichées sous chaque caisse.
    const casse = await db.query(`
      SELECT u.id AS employe_id, u.nom || ' ' || u.prenom AS employe_nom,
             COALESCE(SUM(cv.montant_recu), 0) AS total_encaisse_ventes,
             COALESCE(SUM(cv.kg_achetes) * 2500, 0) AS total_valeur_theorique,
             (SELECT COALESCE(SUM(mc.montant), 0) FROM mouvements_caisse mc
              WHERE mc.employe_id = u.id AND mc.statut = 'approuvee' AND mc.type = 'ajout') AS total_ajouts,
             (SELECT COALESCE(SUM(mc.montant), 0) FROM mouvements_caisse mc
              WHERE mc.employe_id = u.id AND mc.statut = 'approuvee' AND mc.type = 'retrait') AS total_retraits,
             (SELECT COALESCE(SUM(e.montant), 0) FROM encaissements e
              WHERE e.employe_id = u.id AND e.statut = 'approuvee') AS total_verse_patron,
             ${periode ? `
             (SELECT COALESCE(SUM(cv2.kg_achetes) * 2500, 0)
              FROM ventes_journees vj2 JOIN clients_vente cv2 ON cv2.journee_id = vj2.id
              WHERE cv2.caisse_attribution_id = u.id AND vj2.date_vente >= $1::date AND vj2.date_vente <= $2::date) AS periode_theorique,
             (SELECT COALESCE(SUM(cv2b.montant_recu), 0)
              FROM ventes_journees vj2b JOIN clients_vente cv2b ON cv2b.journee_id = vj2b.id
              WHERE cv2b.caisse_attribution_id = u.id AND vj2b.date_vente >= $1::date AND vj2b.date_vente <= $2::date) AS periode_encaisse,
             (SELECT COALESCE(SUM(mc2.montant), 0) FROM mouvements_caisse mc2
              WHERE mc2.employe_id = u.id AND mc2.statut = 'approuvee' AND mc2.type = 'ajout'
                AND mc2.date_mouvement >= $1::date AND mc2.date_mouvement <= $2::date) AS periode_ajouts,
             (SELECT COALESCE(SUM(mc3.montant), 0) FROM mouvements_caisse mc3
              WHERE mc3.employe_id = u.id AND mc3.statut = 'approuvee' AND mc3.type = 'retrait'
                AND mc3.date_mouvement >= $1::date AND mc3.date_mouvement <= $2::date) AS periode_retraits,
             (SELECT COALESCE(SUM(e2.montant), 0) FROM encaissements e2
              WHERE e2.employe_id = u.id AND e2.statut = 'approuvee'
                AND e2.date_encaissement >= $1::date AND e2.date_encaissement <= $2::date)
                AS periode_verse_patron,
             (SELECT (
                COALESCE((SELECT SUM(cv3.montant_recu) FROM ventes_journees vj3 JOIN clients_vente cv3 ON cv3.journee_id = vj3.id
                          WHERE cv3.caisse_attribution_id = u.id AND vj3.date_vente < $1::date), 0)
                + COALESCE((SELECT SUM(mc4.montant) FROM mouvements_caisse mc4
                          WHERE mc4.employe_id = u.id AND mc4.statut = 'approuvee' AND mc4.type = 'ajout' AND mc4.date_mouvement < $1::date), 0)
                - COALESCE((SELECT SUM(mc5.montant) FROM mouvements_caisse mc5
                          WHERE mc5.employe_id = u.id AND mc5.statut = 'approuvee' AND mc5.type = 'retrait' AND mc5.date_mouvement < $1::date), 0)
                - COALESCE((SELECT SUM(e3.montant) FROM encaissements e3
                          WHERE e3.employe_id = u.id AND e3.statut = 'approuvee' AND e3.date_encaissement < $1::date), 0)
              )) AS caisse_debut_periode
             ` : `0 AS periode_theorique, 0 AS periode_encaisse, 0 AS periode_ajouts, 0 AS periode_retraits, 0 AS periode_verse_patron, 0 AS caisse_debut_periode`}
      FROM users u
      LEFT JOIN clients_vente cv ON cv.caisse_attribution_id = u.id
      WHERE u.role = 'employee' AND u.actif = TRUE AND u.rattache_a_id IS NULL
      GROUP BY u.id, u.nom, u.prenom ORDER BY u.nom`, periode ? [periode.date_debut, periode.date_fin || today()] : []);

    const encaissMois = await db.query(
      `SELECT COALESCE(SUM(montant), 0) AS total FROM encaissements WHERE statut = 'approuvee' AND mois = $1`,
      [moisFiltre]
    );
    const encaissTotal = await db.query(
      `SELECT COALESCE(SUM(montant), 0) AS total FROM encaissements WHERE statut = 'approuvee'`
    );

    let stock;
    if (periode) {
      // Le stock de départ est le stock réel à la fin de la veille du début de période.
      const stockDebut = await db.query(`
        SELECT
          (
            COALESCE((SELECT SUM(s.quantite_kg) FROM stocks s WHERE s.date_depot < $1::date), 0)
            - COALESCE((SELECT SUM(cv.kg_achetes) FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id WHERE vj.date_vente < $1::date), 0)
            - COALESCE((SELECT SUM(p.kg_perdus) FROM pertes_stock p WHERE p.date_perte < $1::date), 0)
            - COALESCE((SELECT SUM(r.quantite_kg) FROM retraits_stock r WHERE r.date_retrait < $1::date), 0)
          ) AS kg_restant_avant
      `, [periode.date_debut]);

      const stockPeriode = await db.query(`
        SELECT
          COALESCE((SELECT SUM(s.quantite_kg) FROM stocks s WHERE s.date_depot >= $1::date AND s.date_depot <= $2::date), 0) AS kg_ajoutes,
          COALESCE((SELECT SUM(cv.kg_achetes) FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id WHERE vj.date_vente >= $1::date AND vj.date_vente <= $2::date), 0) AS kg_vendus,
          COALESCE((SELECT SUM(p.kg_perdus) FROM pertes_stock p WHERE p.date_perte >= $1::date AND p.date_perte <= $2::date), 0) AS kg_perdus,
          COALESCE((SELECT SUM(r.quantite_kg) FROM retraits_stock r WHERE r.date_retrait >= $1::date AND r.date_retrait <= $2::date), 0) AS kg_retires
      `, [periode.date_debut, periode.date_fin || today()]);

      const debut = parseFloat(stockDebut.rows[0].kg_restant_avant || 0);
      const ajoute = parseFloat(stockPeriode.rows[0].kg_ajoutes || 0);
      const vendu = parseFloat(stockPeriode.rows[0].kg_vendus || 0);
      const perdu = parseFloat(stockPeriode.rows[0].kg_perdus || 0);
      const retire = parseFloat(stockPeriode.rows[0].kg_retires || 0);
      stock = {
        total_kg_achete: debut + ajoute,
        total_kg_vendu: vendu,
        total_kg_perdu: perdu,
        total_kg_retire: retire,
        kg_stock_avant_periode: debut,
        kg_ajoutes_periode: ajoute,
        reste_kg: debut + ajoute - vendu - perdu - retire,
      };
    } else {
      const r = await db.query(`
        SELECT COALESCE(SUM(s.quantite_kg), 0) AS total_achete,
         (SELECT COALESCE(SUM(kg_achetes), 0) FROM clients_vente) AS total_vendu,
         (SELECT COALESCE(SUM(kg_perdus), 0) FROM pertes_stock) AS total_kg_perdu,
         (SELECT COALESCE(SUM(quantite_kg), 0) FROM retraits_stock) AS total_kg_retire
        FROM stocks s`);
      const achete = parseFloat(r.rows[0].total_achete || 0);
      const vendu = parseFloat(r.rows[0].total_vendu || 0);
      const perdu = parseFloat(r.rows[0].total_kg_perdu || 0);
      const retire = parseFloat(r.rows[0].total_kg_retire || 0);
      stock = {
        total_kg_achete: achete,
        total_kg_vendu: vendu,
        total_kg_perdu: perdu,
        total_kg_retire: retire,
        reste_kg: achete - vendu - perdu - retire,
      };
    }

    const clientsDuJour = await db.query(`
      SELECT cv.*,
             u.nom || ' ' || u.prenom AS employe_nom,
             ROW_NUMBER() OVER (
               ORDER BY cv.created_at ASC NULLS LAST, cv.heure_approx ASC NULLS LAST, cv.id ASC
             ) AS numero_client_global
      FROM clients_vente cv
      JOIN ventes_journees vj ON cv.journee_id = vj.id
      JOIN users u ON vj.employe_id = u.id
      WHERE vj.date_vente = $1 ${empFilter}
      ORDER BY cv.created_at ASC NULLS LAST, cv.heure_approx ASC NULLS LAST, cv.id ASC`, params);

    const demandesEnAttente = await db.query(`SELECT COUNT(*) AS nb FROM demandes WHERE statut = 'en_attente'`);

    const caissePeriodStart = periode?.date_debut;
    const caissePeriodEnd = periode?.date_fin || today();
    let totauxMois, encaissementsMois;
    if (periode) {
      totauxMois = await db.query(`
        SELECT COALESCE(SUM(CASE WHEN type='retrait' THEN montant END),0) AS retraits,
               COALESCE(SUM(CASE WHEN type='ajout' THEN montant END),0) AS ajouts
        FROM mouvements_caisse WHERE statut='approuvee' AND date_mouvement >= $1::date AND date_mouvement <= $2::date`, [caissePeriodStart, caissePeriodEnd]);
      encaissementsMois = await db.query(`
        SELECT COALESCE(SUM(montant),0) AS encaissements
        FROM encaissements WHERE statut='approuvee' AND date_encaissement >= $1::date AND date_encaissement <= $2::date`, [caissePeriodStart, caissePeriodEnd]);
    } else {
      totauxMois = await db.query(`
        SELECT COALESCE(SUM(CASE WHEN type='retrait' THEN montant END),0) AS retraits,
               COALESCE(SUM(CASE WHEN type='ajout' THEN montant END),0) AS ajouts
        FROM mouvements_caisse WHERE statut='approuvee' AND mois=$1`, [moisFiltre]);
      encaissementsMois = await db.query(`SELECT COALESCE(SUM(montant),0) AS encaissements FROM encaissements WHERE statut='approuvee' AND mois=$1`, [moisFiltre]);
    }

    const retraitsTotal = await db.query(`
      SELECT COALESCE(SUM(CASE WHEN type='retrait' THEN montant END),0) AS retraits,
             COALESCE(SUM(CASE WHEN type='ajout' THEN montant END),0) AS ajouts
      FROM mouvements_caisse WHERE statut='approuvee'`);
    const encaissementsTotal = await db.query(`SELECT COALESCE(SUM(montant),0) AS encaissements FROM encaissements WHERE statut='approuvee'`);

    res.json({
      date: dateFiltre,
      mois: moisFiltre,
      periode_active: Boolean(periode),
      periode: periode ? {
        id: periode.id,
        date_debut: periode.date_debut,
        date_fin: periode.date_fin,
        commentaire: periode.commentaire,
      } : null,
      stats_par_employe: statsJour.rows,
      totaux_jour: totauxJour,
      casse_employes: casse.rows,
      casse_autres: await caisseHorsComptesPrincipaux(),
      encaissements: {
        mois: parseFloat(encaissMois.rows[0].total),
        total: parseFloat(encaissTotal.rows[0].total),
        mois_filtre: moisFiltre,
      },
      totaux_mois: {
        retraits: parseFloat(totauxMois.rows[0].retraits),
        ajouts: parseFloat(totauxMois.rows[0].ajouts),
        encaissements: parseFloat(encaissementsMois.rows[0].encaissements),
      },
      caisse_cumulee: {
        retraits: parseFloat(retraitsTotal.rows[0].retraits),
        ajouts: parseFloat(retraitsTotal.rows[0].ajouts),
        encaissements: parseFloat(encaissementsTotal.rows[0].encaissements),
      },
      stock,
      clients_du_jour: clientsDuJour.rows,
      nb_demandes_attente: parseInt(demandesEnAttente.rows[0].nb),
    });
  } catch (err) {
    console.error('dashboard:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── DEMANDES UNIFIÉES ───────────────────────────────────────
const listerDemandes = async (req, res) => {
  const { statut, type, periode_id, mois, employe_id } = req.query;
  try {
    let q = `SELECT d.*, u.nom || ' ' || u.prenom AS employe_nom, u.email AS employe_email, u.photo_url,
             CASE
               WHEN d.type='mouvement_caisse' THEN (SELECT commentaire FROM mouvements_caisse WHERE id=d.ref_id)
               WHEN d.type='encaissement' THEN (SELECT commentaire FROM encaissements WHERE id=d.ref_id)
               WHEN d.type='annulation_reste' THEN (SELECT reste_annule_motif FROM clients_vente WHERE id=d.ref_id)
               ELSE NULL
             END AS commentaire_demande
             FROM demandes d JOIN users u ON d.employe_id = u.id WHERE 1=1`;
    const params = [];
    if (employe_id) { params.push(employe_id); q += ` AND d.employe_id = $${params.length}`; }
    if (statut) { params.push(statut); q += ` AND d.statut = $${params.length}`; }
    if (type)   { params.push(type);   q += ` AND d.type = $${params.length}`; }
    if (periode_id) {
      params.push(periode_id);
      q += ` AND d.created_at::date BETWEEN (SELECT date_debut FROM periodes_dashboard WHERE id = $${params.length})
             AND COALESCE((SELECT date_fin FROM periodes_dashboard WHERE id = $${params.length}), CURRENT_DATE)`;
    }
    if (mois) { params.push(mois); q += ` AND TO_CHAR(d.created_at, 'YYYY-MM') = $${params.length}`; }
    q += ' ORDER BY d.created_at DESC';
    const r = await db.query(q, params);
    res.json(r.rows);
  } catch (err) { console.error('listerDemandes:', err); res.status(500).json({ message: 'Erreur serveur.' }); }
};

const listerMesDemandes = async (req, res) => {
  try {
    const r = await db.query(
      `SELECT d.*,
              CASE
                WHEN d.type='mouvement_caisse' THEN (SELECT commentaire FROM mouvements_caisse WHERE id=d.ref_id)
                WHEN d.type='encaissement' THEN (SELECT commentaire FROM encaissements WHERE id=d.ref_id)
                WHEN d.type='annulation_reste' THEN (SELECT reste_annule_motif FROM clients_vente WHERE id=d.ref_id)
                ELSE NULL
              END AS commentaire_demande
       FROM demandes d WHERE d.employe_id=$1 ORDER BY d.created_at DESC`,
      [req.user.id]
    );
    res.json(r.rows);
  } catch (err) {
    console.error('listerMesDemandes:', err);
    res.status(500).json({ message: 'Impossible de charger vos demandes.' });
  }
};

const traiterDemande = async (req, res) => {
  const { id } = req.params;
  const { statut } = req.body;
  if (!['approuvee', 'refusee'].includes(statut))
    return res.status(400).json({ message: 'Statut invalide.' });

  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const dr = await client.query("SELECT * FROM demandes WHERE id = $1 AND statut = 'en_attente'", [id]);
    if (!dr.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Demande non trouvée ou déjà traitée.' });
    }
    const demande = dr.rows[0];
    const expireAt = statut === 'approuvee' && demande.type === 'modification_journee'
      ? new Date(Date.now() + 24 * 3600 * 1000).toISOString() : null;

    await client.query(
      `UPDATE demandes SET statut=$1, approuve_par=$2, approuve_at=NOW(), expire_at=$3 WHERE id=$4`,
      [statut, req.user.id, expireAt, id]
    );

    if (statut === 'approuvee') {
      if (demande.type === 'annulation_reste') {
        await client.query(
          `UPDATE clients_vente SET reste_annule = TRUE, reste_annule_statut = 'approuvee' WHERE id = $1`,
          [demande.ref_id]
        );
      } else if (demande.type === 'mouvement_caisse') {
        await client.query(
          `UPDATE mouvements_caisse SET statut = 'approuvee', approuve_par=$1, approuve_at=NOW() WHERE id=$2`,
          [req.user.id, demande.ref_id]
        );
      } else if (demande.type === 'encaissement') {
        await client.query(
          `UPDATE encaissements SET statut = 'approuvee', approuve_par=$1, approuve_at=NOW() WHERE id=$2`,
          [req.user.id, demande.ref_id]
        );
      }
    } else {
      if (demande.type === 'annulation_reste') {
        await client.query(`UPDATE clients_vente SET reste_annule_statut = 'refusee' WHERE id = $1`, [demande.ref_id]);
      } else if (demande.type === 'mouvement_caisse') {
        await client.query(`UPDATE mouvements_caisse SET statut = 'refusee' WHERE id = $1`, [demande.ref_id]);
      } else if (demande.type === 'encaissement') {
        await client.query(`UPDATE encaissements SET statut = 'refusee' WHERE id = $1`, [demande.ref_id]);
      }
    }

    await client.query('COMMIT');
    const updated = await db.query('SELECT * FROM demandes WHERE id = $1', [id]);
    res.json({ message: `Demande ${statut}.`, demande: updated.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('traiterDemande:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  } finally { client.release(); }
};

const demanderModification = async (req, res) => {
  const { journee_id, motif } = req.body;
  if (!journee_id || !motif) return res.status(400).json({ message: 'journee_id et motif requis.' });

  try {
    const j = await db.query(
      'SELECT * FROM ventes_journees WHERE id = $1 AND employe_id = $2', [journee_id, req.user.id]
    );
    if (!j.rows.length) return res.status(404).json({ message: 'Journée non trouvée.' });
    const dateVenteStr = versDateStr(j.rows[0].date_vente);
    if (!dateDans45Jours(dateVenteStr))
      return res.status(403).json({ message: 'Vous ne pouvez pas demander la modification d’une journée datant de plus de 45 jours.' });

    const existante = await db.query(
      `SELECT id FROM demandes WHERE ref_id = $1 AND type = 'modification_journee' AND statut = 'en_attente'`,
      [journee_id]
    );
    if (existante.rows.length)
      return res.status(409).json({ message: 'Une demande est déjà en cours.' });

    const r = await db.query(
      `INSERT INTO demandes (employe_id, type, ref_id, ref_table, date_cible, motif, meta)
       VALUES ($1, 'modification_journee', $2, 'ventes_journees', $3, $4, $5) RETURNING *`,
      [req.user.id, journee_id, dateVenteStr, motif,
       JSON.stringify({ journee_id, date: dateVenteStr })]
    );
    res.status(201).json({ message: "Demande envoyée.", demande: r.rows[0] });
  } catch (err) {
    console.error('demanderModification:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── REVENUS / VENTES PÉRIODE (admin) ─────────────────────────
const resolvePeriodeForQuery = async (periode_id) => {
  if (!periode_id) return null;
  const r = await db.query('SELECT * FROM periodes_dashboard WHERE id = $1', [periode_id]);
  return r.rows[0] || null;
};

/**
 * GET /api/ventes/synthese-caisse?debut=YYYY-MM-DD&fin=YYYY-MM-DD[&type_stock=...]
 * Alimente les blocs « Chiffre d'affaires » et « Argent retiré » du tableau de bord (admin).
 *
 * Classement des mouvements de caisse approuvés selon QUI les a approuvés :
 *   - approuvé par le patron (admin)  → opération « avec le patron »
 *   - approuvé par un employé        → transfert « entre employés »
 */
const syntheseCaisse = async (req, res) => {
  const { debut, fin, type_stock } = req.query;
  const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
  if (!dateOk(debut) || !dateOk(fin) || debut > fin)
    return res.status(400).json({ message: 'Période invalide : choisis une date de début et une date de fin valides.' });
  try {
    const [ventes, venteStock, mouv, enc] = await Promise.all([
      db.query(`SELECT COALESCE(SUM(cv.montant_recu),0) AS total, COALESCE(SUM(cv.kg_achetes)*${PRIX_KG},0) AS theorique
                FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
                WHERE vj.date_vente BETWEEN $1::date AND $2::date`, [debut, fin]),
      type_stock
        ? db.query(`SELECT COALESCE(SUM(cv.montant_recu),0) AS total FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
                    WHERE cv.type_stock = $1 AND vj.date_vente BETWEEN $2::date AND $3::date`, [type_stock, debut, fin])
        : Promise.resolve({ rows: [{ total: 0 }] }),
      db.query(`SELECT mc.type, (COALESCE(ap.role, 'admin') <> 'employee') AS par_patron, COALESCE(SUM(mc.montant),0) AS total
                FROM mouvements_caisse mc LEFT JOIN users ap ON ap.id = mc.approuve_par
                WHERE mc.statut = 'approuvee' AND mc.date_mouvement BETWEEN $1::date AND $2::date
                GROUP BY mc.type, 2`, [debut, fin]),
      db.query(`SELECT COALESCE(SUM(montant),0) AS total FROM encaissements
                WHERE statut = 'approuvee' AND date_encaissement BETWEEN $1::date AND $2::date`, [debut, fin]),
    ]);
    const m = (type, patron) => parseFloat(mouv.rows.find(r => r.type === type && r.par_patron === patron)?.total || 0);
    const revenu = parseFloat(ventes.rows[0].total);
    const ajoutsEmployes = m('ajout', false);
    const ajoutsPatron = m('ajout', true);
    const retraitsPatron = m('retrait', true);
    const versements = parseFloat(enc.rows[0].total);
    const retireParPatron = retraitsPatron + versements;
    const retireEntreEmployes = m('retrait', false);
    res.json({
      debut, fin,
      revenu_ventes: revenu,
      theorique_ventes: parseFloat(ventes.rows[0].theorique),
      revenu_stock: parseFloat(venteStock.rows[0].total),
      ajouts_entre_employes: ajoutsEmployes,
      ajouts_employes_patron: ajoutsPatron,
      ca_total: revenu + ajoutsEmployes + ajoutsPatron,
      retraits_patron: retraitsPatron,
      versements_patron: versements,
      retire_par_patron: retireParPatron,
      retire_entre_employes: retireEntreEmployes,
      retire_total: retireParPatron + retireEntreEmployes,
    });
  } catch (err) {
    console.error('syntheseCaisse:', err);
    res.status(500).json({ message: 'Impossible de charger la synthèse de caisse.' });
  }
};

const revenusVentes = async (req, res) => {
  const { mois, annee, type_stock, periode_id } = req.query;
  try {
    const periode = await resolvePeriodeForQuery(periode_id);
    let revenuMois = 0;
    let revenuAnnee = 0;
    let revenuStock = 0;
    let theoriqueMois = 0;
    let theoriqueAnnee = 0;

    if (periode) {
      const fin = periode.date_fin || today();
      const r = await db.query(`
        SELECT COALESCE(SUM(cv.montant_recu),0) AS total,
               COALESCE(SUM(cv.kg_achetes)*${PRIX_KG},0) AS theorique
        FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE vj.date_vente BETWEEN $1::date AND $2::date`, [periode.date_debut, fin]);
      revenuMois = parseFloat(r.rows[0].total);
      theoriqueMois = parseFloat(r.rows[0].theorique);
      if (type_stock) {
        const rs = await db.query(`
          SELECT COALESCE(SUM(cv.montant_recu),0) AS total
          FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
          WHERE cv.type_stock = $1 AND vj.date_vente BETWEEN $2::date AND $3::date`, [type_stock, periode.date_debut, fin]);
        revenuStock = parseFloat(rs.rows[0].total);
      }
    } else {
      const moisFiltre = mois || new Date().toISOString().slice(0, 7);
      const anneeFiltre = annee || new Date().getFullYear();
      const rm = await db.query(`
        SELECT COALESCE(SUM(cv.montant_recu),0) AS total,
               COALESCE(SUM(cv.kg_achetes)*${PRIX_KG},0) AS theorique
        FROM ventes_journees vj LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE TO_CHAR(vj.date_vente,'YYYY-MM') = $1`, [moisFiltre]);
      const ra = await db.query(`
        SELECT COALESCE(SUM(cv.montant_recu),0) AS total,
               COALESCE(SUM(cv.kg_achetes)*${PRIX_KG},0) AS theorique
        FROM ventes_journees vj LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE EXTRACT(YEAR FROM vj.date_vente) = $1`, [anneeFiltre]);
      revenuMois = parseFloat(rm.rows[0].total);
      theoriqueMois = parseFloat(rm.rows[0].theorique);
      revenuAnnee = parseFloat(ra.rows[0].total);
      theoriqueAnnee = parseFloat(ra.rows[0].theorique);
      if (type_stock) {
        const rs = await db.query(`SELECT COALESCE(SUM(montant_recu),0) AS total FROM clients_vente WHERE type_stock = $1`, [type_stock]);
        revenuStock = parseFloat(rs.rows[0].total);
      }
    }

    res.json({
      mois: revenuMois, annee: revenuAnnee, stock: revenuStock,
      theorique_mois: theoriqueMois, theorique_annee: theoriqueAnnee,
      periode: periode || null,
    });
  } catch (err) {
    console.error('revenusVentes:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

const ventesJournalier = async (req, res) => {
  const { mois, periode_id } = req.query;
  try {
    const periode = await resolvePeriodeForQuery(periode_id);
    let r;
    if (periode) {
      const fin = periode.date_fin || today();
      r = await db.query(`
        SELECT vj.date_vente::TEXT AS date,
               COUNT(cv.id) AS nb_clients,
               COALESCE(SUM(cv.kg_achetes),0) AS kg_total,
               COALESCE(SUM(cv.montant_recu),0) AS montant_encaisse
        FROM ventes_journees vj LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE vj.date_vente BETWEEN $1::date AND $2::date
        GROUP BY vj.date_vente ORDER BY vj.date_vente DESC`, [periode.date_debut, fin]);
    } else {
      const moisFiltre = mois || new Date().toISOString().slice(0,7);
      r = await db.query(`
        SELECT vj.date_vente::TEXT AS date,
               COUNT(cv.id) AS nb_clients,
               COALESCE(SUM(cv.kg_achetes),0) AS kg_total,
               COALESCE(SUM(cv.montant_recu),0) AS montant_encaisse
        FROM ventes_journees vj LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE TO_CHAR(vj.date_vente,'YYYY-MM') = $1
        GROUP BY vj.date_vente ORDER BY vj.date_vente DESC`, [moisFiltre]);
    }
    res.json(r.rows);
  } catch (err) {
    console.error('ventesJournalier:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};

// ─── RESTES CUMULÉS (rabais / montants non perçus) ──────────
const RESTE_SQL = `COALESCE(SUM(CASE WHEN cv.reste_annule THEN 0
                    ELSE GREATEST(0, cv.kg_achetes*${PRIX_KG} - cv.montant_recu) END),0)`;

const statsRestes = async (req, res) => {
  const moisFiltre  = req.query.mois || new Date().toISOString().slice(0, 7);
  const anneeFiltre = req.query.annee || new Date().getFullYear();
  const periodeId = req.query.periode_id;
  try {
    if (periodeId) {
      const pr = await db.query('SELECT * FROM periodes_dashboard WHERE id = $1', [periodeId]);
      if (!pr.rows.length) return res.status(404).json({ message: 'Période introuvable.' });
      const p = pr.rows[0];
      const fin = p.date_fin || today();
      const r = await db.query(`
        SELECT ${RESTE_SQL} AS reste
        FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE vj.date_vente BETWEEN $1::date AND $2::date`, [p.date_debut, fin]);
      return res.json({
        periode: { id: p.id, date_debut: p.date_debut, date_fin: p.date_fin },
        mois: { reste_cumule: parseFloat(r.rows[0].reste), periode_id: p.id },
        annee: null,
      });
    }

    const [rm, ra] = await Promise.all([
      db.query(`
        SELECT ${RESTE_SQL} AS reste
        FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE TO_CHAR(vj.date_vente, 'YYYY-MM') = $1`, [moisFiltre]),
      db.query(`
        SELECT ${RESTE_SQL} AS reste
        FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE EXTRACT(YEAR FROM vj.date_vente) = $1`, [anneeFiltre]),
    ]);
    res.json({
      mois:  { reste_cumule: parseFloat(rm.rows[0].reste), mois_filtre: moisFiltre },
      annee: { reste_cumule: parseFloat(ra.rows[0].reste), annee_filtre: anneeFiltre },
    });
  } catch (err) {
    console.error('statsRestes:', err);
    res.status(500).json({ message: 'Erreur serveur.' });
  }
};


// ─── GRAPHIQUES ANALYTIQUES ADMIN ─────────────────────────────
// Les ventes sont agrégées par vendeur réel, sans les transférer au compte principal.
const graphiquesAdmin = async (req, res) => {
  const { date_debut, date_fin } = req.query;
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  if (!isoDate.test(String(date_debut || '')) || !isoDate.test(String(date_fin || '')) || date_debut > date_fin) {
    return res.status(400).json({ message: 'Une date de début et une date de fin valides sont requises.' });
  }
  try {
    const ventes = await db.query(`
      SELECT vj.date_vente::text AS date, TO_CHAR(vj.date_vente, 'DD/MM') AS date_label,
             COALESCE(SUM(cv.kg_achetes), 0)::float AS kg,
             COALESCE(SUM(cv.montant_recu), 0)::float AS ca
      FROM ventes_journees vj
      JOIN clients_vente cv ON cv.journee_id = vj.id
      JOIN users u ON u.id = cv.caisse_attribution_id AND u.role = 'employee'
      WHERE vj.date_vente BETWEEN $1::date AND $2::date
      GROUP BY vj.date_vente ORDER BY vj.date_vente`, [date_debut, date_fin]);

    const employes = await db.query(`
      SELECT u.id AS employe_id, u.nom || ' ' || u.prenom AS employe_nom,
             COALESCE(SUM(cv.montant_recu), 0)::float AS ca,
             COALESCE(SUM(cv.kg_achetes), 0)::float AS kg, COUNT(cv.id)::int AS nb_ventes,
             u.rattache_a_id AS rattache_a_id
      FROM users u
      LEFT JOIN ventes_journees vj ON vj.employe_id = u.id AND vj.date_vente BETWEEN $1::date AND $2::date
      LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
      WHERE u.role = 'employee'
      GROUP BY u.id, u.nom, u.prenom, u.rattache_a_id ORDER BY ca DESC, employe_nom ASC`, [date_debut, date_fin]);

    // Ajouts d'argent réellement approuvés en caisse, regroupés par date.
    // Ils sont ajoutés aux encaissements de ventes pour le calcul du bénéfice estimé.
    const ajoutsCaisse = await db.query(`
      SELECT mc.date_mouvement::text AS date,
             COALESCE(SUM(mc.montant), 0)::float AS montant
      FROM mouvements_caisse mc
      JOIN users u ON u.id = COALESCE((SELECT rattache_a_id FROM users WHERE id = mc.employe_id), mc.employe_id)
      WHERE mc.statut = 'approuvee'
        AND mc.type = 'ajout'
        AND mc.date_mouvement BETWEEN $1::date AND $2::date
        AND u.role = 'employee'
      GROUP BY mc.date_mouvement
      ORDER BY mc.date_mouvement
    `, [date_debut, date_fin]);

    const produits = await db.query(`
      SELECT COALESCE(NULLIF(BTRIM(cv.type_stock), ''), 'Produit non précisé') AS produit,
             COALESCE(SUM(cv.kg_achetes), 0)::float AS kg,
             COALESCE(SUM(cv.montant_recu), 0)::float AS ca
      FROM ventes_journees vj JOIN clients_vente cv ON cv.journee_id = vj.id
      WHERE vj.date_vente BETWEEN $1::date AND $2::date
      GROUP BY COALESCE(NULLIF(BTRIM(cv.type_stock), ''), 'Produit non précisé')
      ORDER BY kg DESC, produit ASC LIMIT 10`, [date_debut, date_fin]);

    // Le graphique de poids est optionnel : une base qui n'a pas encore reçu
    // la migration poids-poissons.sql doit tout de même pouvoir charger les
    // graphiques de chiffre d'affaires et de bénéfice.
    let poidsVendus = { rows: [] };
    let poidsErreur = null;
    try {
      poidsVendus = await db.query(`
      WITH ventes_normalisees AS (
        SELECT CASE
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('200g','200gr') THEN '200g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('300g','300gr') THEN '300g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('400g','400gr') THEN '400g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('500g','500gr') THEN '500g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('600g','600gr') THEN '600g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('700g','700gr') THEN '700g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('800g','800gr') THEN '800g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('900g','900gr') THEN '900g'
                 WHEN LOWER(REPLACE(REPLACE(BTRIM(cv.poids_categorie), ' ', ''), ',', '.')) IN ('1kg','1000g','1000gr') THEN '1kg'
               END AS poids_categorie,
               cv.kg_achetes,
               cv.montant_recu
        FROM ventes_journees vj
        JOIN clients_vente cv ON cv.journee_id = vj.id
        WHERE vj.date_vente BETWEEN $1::date AND $2::date
          AND LOWER(REPLACE(REPLACE(BTRIM(COALESCE(cv.poids_categorie, '')), ' ', ''), ',', '.')) IN
            ('200g','200gr','300g','300gr','400g','400gr','500g','500gr','600g','600gr','700g','700gr','800g','800gr','900g','900gr','1kg','1000g','1000gr')
      ), poids_agreges AS (
        SELECT poids_categorie,
               COALESCE(SUM(kg_achetes), 0)::float AS kg,
               COALESCE(SUM(montant_recu), 0)::float AS ca
        FROM ventes_normalisees
        GROUP BY poids_categorie
        HAVING COALESCE(SUM(kg_achetes), 0) > 0
      )
      SELECT poids_categorie, kg, ca
      FROM poids_agreges
      ORDER BY CASE poids_categorie
        WHEN '200g' THEN 1 WHEN '300g' THEN 2 WHEN '400g' THEN 3
        WHEN '500g' THEN 4 WHEN '600g' THEN 5 WHEN '700g' THEN 6
        WHEN '800g' THEN 7 WHEN '900g' THEN 8 WHEN '1kg' THEN 9 ELSE 10 END
    `, [date_debut, date_fin]);
    } catch (poidsErr) {
      // Ne pas masquer l'erreur : la colonne peut exister et une autre partie de la requête échouer.
      poidsErreur = {
        message: poidsErr.message || 'Erreur SQL inconnue',
        code: poidsErr.code || null,
        detail: poidsErr.detail || null,
        hint: poidsErr.hint || null,
      };
      console.error('Erreur SQL graphique poids:', poidsErreur);
    }

    let kgVendusParBac = { rows: [] };
    try {
      kgVendusParBac = await db.query(`
        SELECT (part->>'bac_numero')::integer AS bac_numero,
               COALESCE(SUM((part->>'quantite_kg')::numeric), 0)::float AS kg
        FROM ventes_journees vj
        JOIN clients_vente cv ON cv.journee_id = vj.id
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(cv.bacs_repartition, '[]'::jsonb)) AS part
        WHERE vj.date_vente BETWEEN $1::date AND $2::date
          AND NULLIF(part->>'bac_numero', '') IS NOT NULL
        GROUP BY (part->>'bac_numero')::integer
        ORDER BY bac_numero
      `, [date_debut, date_fin]);
    } catch (bacErr) {
      console.warn('Répartition des kg vendus par bac indisponible:', bacErr.message);
    }

    const employesParJour = await db.query(`
      SELECT vj.date_vente::text AS date, TO_CHAR(vj.date_vente, 'DD/MM') AS date_label,
             u.id AS employe_id,
             u.nom || ' ' || u.prenom AS employe_nom,
             COALESCE(SUM(cv.montant_recu), 0)::float AS ca,
             COALESCE(SUM(cv.kg_achetes), 0)::float AS kg
      FROM users u
      JOIN ventes_journees vj ON vj.employe_id = u.id
      LEFT JOIN clients_vente cv ON cv.journee_id = vj.id
      WHERE u.role = 'employee'
        AND vj.date_vente BETWEEN $1::date AND $2::date
      GROUP BY vj.date_vente, u.id, u.nom, u.prenom
      ORDER BY vj.date_vente, employe_nom`, [date_debut, date_fin]);

    res.json({
      ventes: ventes.rows,
      ajouts_caisse: ajoutsCaisse.rows,
      employes: employes.rows,
      produits: produits.rows,
      poids_vendus: poidsVendus.rows,
      kg_vendus_par_bac: kgVendusParBac.rows,
      poids_erreur: poidsErreur,
      employes_par_jour: employesParJour.rows,
      date_debut,
      date_fin
    });
  } catch (err) {
    console.error('Erreur graphiquesAdmin:', { message: err.message, code: err.code, detail: err.detail, hint: err.hint, stack: err.stack });
    res.status(500).json({
      message: 'Erreur serveur lors du chargement des graphiques.',
      erreur: {
        message: err.message || 'Erreur inconnue',
        code: err.code || null,
        detail: err.detail || null,
        hint: err.hint || null,
      }
    });
  }
};


// ─── PARAMÈTRES ADMIN : MODIFICATION DES DONNÉES ─────────────
const listerEmployesParametres = async (req, res) => {
  try {
    const r = await db.query("SELECT id, nom, prenom, email FROM users WHERE role='employee' ORDER BY nom, prenom");
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ message: 'Erreur serveur.' }); }
};

const listerJourneesEmploye = async (req, res) => {
  const { employe_id } = req.params;
  try {
    const r = await db.query(`
      SELECT vj.id, vj.date_vente::text AS date_vente,
             COUNT(cv.id)::int AS nb_ventes,
             COALESCE(SUM(cv.kg_achetes),0) AS total_kg,
             COALESCE(SUM(cv.montant_recu),0) AS total_recu
      FROM ventes_journees vj LEFT JOIN clients_vente cv ON cv.journee_id=vj.id
      WHERE vj.employe_id=$1
      GROUP BY vj.id ORDER BY vj.date_vente DESC`, [employe_id]);
    res.json(r.rows);
  } catch (err) { console.error(err); res.status(500).json({ message: 'Erreur serveur.' }); }
};

const modifierDemandeAdmin = async (req, res) => {
  const { id } = req.params;
  const { motif, commentaire, montant, type_mouvement, date_demande, date_approbation, date_cible, statut, meta: metaInput } = req.body;
  if (!['en_attente','approuvee','refusee'].includes(statut))
    return res.status(400).json({ message: 'Statut invalide.' });
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const dr = await client.query('SELECT * FROM demandes WHERE id=$1 FOR UPDATE', [id]);
    if (!dr.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Demande introuvable.' }); }
    const d = dr.rows[0];
    const meta = { ...(typeof d.meta === 'string' ? JSON.parse(d.meta || '{}') : (d.meta || {})), ...(metaInput || {}) };
    if (montant !== undefined && ['mouvement_caisse','encaissement'].includes(d.type)) {
      if (!Number.isFinite(Number(montant)) || Number(montant) <= 0) throw new Error('Montant invalide.');
      meta.montant = Number(montant);
      if (d.type === 'mouvement_caisse') {
        const mouvement = await client.query(
          `UPDATE mouvements_caisse
           SET montant=$1, commentaire=$2, type=$3,
               date_mouvement=COALESCE(NULLIF($4,'')::date,date_mouvement),
               mois=COALESCE(NULLIF($5,'')::varchar,mois)
           WHERE id=$6 RETURNING id`,
          [Number(montant), commentaire ?? motif ?? d.motif, type_mouvement || meta.type_mouvement || 'retrait',
           date_cible || null, (date_cible || '').slice(0,7) || null, d.ref_id]
        );
        if (!mouvement.rowCount) throw new Error('Le mouvement de caisse lié à cette demande est introuvable.');
        meta.montant = Number(montant);
        meta.type_mouvement = type_mouvement || meta.type_mouvement || 'retrait';
      } else {
        const encaissement = await client.query(
          `UPDATE encaissements
           SET montant=$1, commentaire=$2,
               date_encaissement=COALESCE(NULLIF($3,'')::date,date_encaissement),
               mois=COALESCE(NULLIF($4,'')::varchar,mois)
           WHERE id=$5 RETURNING id`,
          [Number(montant), commentaire ?? motif ?? d.motif, date_cible || null,
           (date_cible || '').slice(0,7) || null, d.ref_id]
        );
        if (!encaissement.rowCount) throw new Error('Le versement lié à cette demande est introuvable.');
        meta.montant = Number(montant);
      }
    } else if (d.type === 'mouvement_caisse' && (commentaire !== undefined || motif !== undefined || type_mouvement || date_cible)) {
      await client.query('UPDATE mouvements_caisse SET commentaire=$1, type=COALESCE($2,type), date_mouvement=COALESCE($3,date_mouvement), mois=COALESCE($4,mois) WHERE id=$5',
        [commentaire ?? motif ?? d.motif, type_mouvement || null, date_cible || null, (date_cible || '').slice(0,7) || null, d.ref_id]);
    } else if (d.type === 'encaissement' && (commentaire !== undefined || motif !== undefined || date_cible)) {
      await client.query('UPDATE encaissements SET commentaire=$1, date_encaissement=COALESCE($2,date_encaissement), mois=COALESCE($3,mois) WHERE id=$4',
        [commentaire ?? motif ?? d.motif, date_cible || null, (date_cible || '').slice(0,7) || null, d.ref_id]);
    }
    if (commentaire !== undefined) {
      meta.commentaire = commentaire;
      if (d.type === 'mouvement_caisse') await client.query('UPDATE mouvements_caisse SET commentaire=$1 WHERE id=$2', [commentaire, d.ref_id]);
      if (d.type === 'encaissement') await client.query('UPDATE encaissements SET commentaire=$1 WHERE id=$2', [commentaire, d.ref_id]);
      if (d.type === 'annulation_reste') await client.query('UPDATE clients_vente SET reste_annule_motif=$1 WHERE id=$2', [commentaire, d.ref_id]);
    }
    if (d.type === 'annulation_reste' && motif !== undefined)
      await client.query('UPDATE clients_vente SET reste_annule_motif=$1 WHERE id=$2', [motif, d.ref_id]);
    // Synchroniser le statut de la demande avec le mouvement réellement comptabilisé.
    // La caisse est calculée à partir des mouvements approuvés : le statut et le montant
    // doivent donc toujours être cohérents dans la même transaction.
    const approuveAt = date_approbation !== undefined
      ? (date_approbation ? new Date(date_approbation) : null)
      : (statut === 'en_attente' ? null : (d.approuve_at || new Date()));

    if (d.type === 'mouvement_caisse') {
      await client.query(
        `UPDATE mouvements_caisse
         SET statut=$1::varchar,
             approuve_par=CASE WHEN $1::varchar='approuvee' THEN COALESCE(approuve_par,$2::uuid) ELSE NULL END,
             approuve_at=CASE WHEN $1::varchar='approuvee' THEN $3::timestamptz ELSE NULL END
         WHERE id=$4`,
        [statut, req.user.id, approuveAt, d.ref_id]
      );
    } else if (d.type === 'encaissement') {
      await client.query(
        `UPDATE encaissements
         SET statut=$1::varchar,
             approuve_par=CASE WHEN $1::varchar='approuvee' THEN COALESCE(approuve_par,$2::uuid) ELSE NULL END,
             approuve_at=CASE WHEN $1::varchar='approuvee' THEN $3::timestamptz ELSE NULL END
         WHERE id=$4`,
        [statut, req.user.id, approuveAt, d.ref_id]
      );
    }

    await client.query(`UPDATE demandes SET motif=$1, meta=$2::jsonb, date_cible=COALESCE($3,date_cible),
      created_at=COALESCE($4,created_at), statut=$5::varchar, approuve_at=$6,
      approuve_par=CASE WHEN $5::varchar='en_attente' THEN NULL ELSE COALESCE(approuve_par,$8::uuid) END,
      expire_at=CASE WHEN $5::varchar='en_attente' THEN NULL
        WHEN $5::varchar='approuvee' AND $9::varchar='modification_journee' THEN COALESCE(expire_at,NOW()+INTERVAL '24 hours')
        ELSE expire_at END WHERE id=$7`,
      [motif ?? commentaire ?? d.motif, JSON.stringify(meta), date_cible || null, date_demande || null, statut, approuveAt, id, req.user.id, d.type]);
    await client.query('COMMIT');
    const updated = await db.query('SELECT * FROM demandes WHERE id=$1', [id]);
    res.json({ demande: updated.rows[0], message: 'Demande modifiée.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('modifierDemandeAdmin:', err);
    res.status(400).json({ message: err.message || 'Erreur lors de la modification.' });
  } finally { client.release(); }
};

const verifierCodeHistorique = (req, res, next) => {
  const code = req.body?.code_developpeur || req.headers['x-developer-code'];
  if (String(code || '') !== String(process.env.DEVELOPER_OVERRIDE_CODE || '52647'))
    return res.status(403).json({ message: 'Code développeur incorrect.' });
  next();
};

const modifierJourneeHistorique = async (req, res) => {
  const { journee_id } = req.params;
  try {
    const j = await db.query('SELECT date_vente FROM ventes_journees WHERE id=$1', [journee_id]);
    if (!j.rows.length) return res.status(404).json({ message: 'Journée introuvable.' });
    if (dateDans45Jours(j.rows[0].date_vente))
      return res.status(400).json({ message: 'Le code spécial est réservé aux journées de plus de 45 jours.' });
    res.json({ autorisation: true });
  } catch (err) { console.error(err); res.status(500).json({ message: 'Erreur serveur.' }); }
};

module.exports = {
  getOuCreerJournee, ajouterClient, modifierClient, supprimerClient,
  demanderAnnulationReste, creerMouvementCaisse, creerEncaissement,
  graphiqueEmploye, dashboard, listerDemandes, listerMesDemandes, traiterDemande, demanderModification,
  revenusVentes, syntheseCaisse, ventesJournalier, statsRestes, graphiquesAdmin,
  listerEmployesParametres, listerJourneesEmploye, modifierDemandeAdmin, verifierCodeHistorique, modifierJourneeHistorique,
};
