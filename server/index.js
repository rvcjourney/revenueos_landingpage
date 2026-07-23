import './env.js'; // must be the first import — routes below read process.env at module load time
import express from 'express';
import cors from 'cors';
import projectsRouter from './routes/projects.js';
import generateRouter from './routes/generate.js';

const app = express();
app.use(cors());
app.use(express.json());

app.use('/api/projects', projectsRouter);
app.use('/api/generate', generateRouter);

const port = process.env.PORT || 3001;
app.listen(port, () => console.log(`Server listening on :${port}`));
