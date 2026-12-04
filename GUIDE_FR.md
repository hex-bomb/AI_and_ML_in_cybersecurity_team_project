# Aurum Motors, en bref

Aurum Motors est un faux concessionnaire de voitures de luxe. Le projet montre comment brancher un chat sur le système d'une autre entreprise, avec les droits, les documents et l'historique qui restent chez le client.

Cinq services tournent en permanence :

- PostgreSQL garde les comptes, les rôles, les voitures, les chats et les messages ;
- le service Java Spring Boot sert l'API et le site React ;
- le bot Python mène la conversation ;
- le service documents découpe les fichiers et les range dans LanceDB ;
- le proxy LLM parle à GigaChat.

Ollama peut remplacer GigaChat en local. Le bot lit les droits dans PostgreSQL à chaque requête, masque les données personnelles structurées, vérifie les injections, appelle les outils autorisés, puis répond en texte et en blocs d'interface. Les étapes partent dans LangSmith.

## Le mode code

Prends un enfant qui veut faire un gâteau. Il ne touche pas aux placards. Il écrit une recette sur une feuille : prends la farine, casse deux œufs, mets au four. Un adulte lit la recette et exécute seulement les lignes autorisées.

Le mode code fonctionne de la même façon. Le modèle écrit un petit programme Python avec les outils du chat. Notre programme lit le texte, vérifie chaque instruction, puis appelle les outils un par un. Le modèle ne lance rien lui-même.

Les garde-fous sont simples :

- les imports, les fichiers, les appels indirects et les attributs autres que `dict.get` sont refusés ;
- le code est limité à 2 000 caractères, 6 appels d'outils et 5 000 étapes ;
- le modèle ne reçoit que les outils autorisés pour la personne connectée.

La recette peut ressembler à ceci :

```python
cars = list_cars(max_price=20000000)
found = search_documents(query="garantie")
```

`list_cars` et `search_documents` sont des fonctions Python préparées par l'équipe. Le modèle peut les appeler avec des arguments simples. Il ne peut pas ouvrir un fichier ni lancer une commande système. Une recette qui sort du cadre est refusée avant l'exécution.

## A2UI

Pense à une boîte de pièces de Lego prévues pour le chat. Il y a une carte de voiture, une grille de voitures, un tableau de caractéristiques, un bloc de financement, une liste de sources et un bloc d'actions. Chaque pièce a un nom et des cases obligatoires.

Le modèle choisit une ou plusieurs pièces dans le catalogue et remplit les cases. Le serveur vérifie que la pièce existe et que les cases obligatoires sont là. Le site sait déjà dessiner chaque pièce avec les composants shadcn.

Un bloc s'écrit comme ceci :

```json
{
  "type": "carCard",
  "props": { "car_id": 3, "title": "Porsche 911 Carrera 4S", "price": 19750000 }
}
```

Si le type est inconnu ou si un champ obligatoire manque, le serveur supprime le bloc. Les liens et les images passent aussi par un filtre. Le rendu garde le même style d'une réponse à l'autre, et le modèle ne peut pas injecter de HTML ou de JavaScript dans la page.

Le texte répond à la question. Les blocs montrent les chiffres et les voitures sans que le modèle ait à construire l'interface.
