const router=require('express').Router();const c=require('../controllers/stockEmployeController');const {authenticate}=require('../middleware/auth');
router.use(authenticate);router.get('/resume',c.resume);router.get('/graphique',c.graphique);router.get('/prix',c.prix);router.post('/prix',c.updatePrix);router.delete('/mouvements/:id',c.deleteMovement)
router.get('/transferts',c.listTransferts)
router.post('/transferts',c.addTransfert)
router.delete('/transferts/:id',c.deleteTransfert);router.delete('/:id',c.deleteDepot);router.get('/bacs',c.bacs);router.get('/',c.list);router.post('/',c.add);router.post('/mouvements',c.movement);router.get('/historique',c.history);module.exports=router;
