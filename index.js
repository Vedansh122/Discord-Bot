import 'dotenv/config';
import fs from 'node:fs';
import express from 'express';
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} from 'discord.js';

// ==========================================
// CONFIGURATION
// ==========================================
const { DISCORD_TOKEN, CLIENT_ID } = process.env;

if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or CLIENT_ID in .env');
  process.exit(1);
}

const DATA_FILE = './data.json';
let db = {};

const app = express();
const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
    res.status(200).send("Cricket Auction Bot is running!");
});

app.get("/health", (req, res) => {
    res.status(200).json({
        status: "online",
        bot: client.isReady(),
        username: client.user?.tag || null
    });
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`HTTP server listening on port ${PORT}`);
});
if (fs.existsSync(DATA_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    console.error('data.json contains invalid JSON.');
    process.exit(1);
  }
}

// ==========================================
// DATABASE HELPERS
// ==========================================
function saveDb() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

function stateFor(guildId) {
  if (!db[guildId]) {
    db[guildId] = {
      auctionName: 'Cricket Auction',
      initialPurse: 80,
      expectedTeams: 0,
      started: false,
      ended: false,
      teams: [],
      players: [],
      currentPlayerId: null
    };

    saveDb();
  }

  return db[guildId];
}

function money(value) {
  return `₹${Number(value).toFixed(2).replace(/\.00$/, '')} Cr`;
}

// ==========================================
// CSV PARSER
// Supports quoted values and commas in quotes.
// ==========================================
function parseCsv(text) {
  const records = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"' && field.length === 0) {
      quoted = true;
    } else if (char === ',') {
      row.push(field.trim());
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') {
        i++;
      }

      row.push(field.trim());

      if (row.some(value => value !== '')) {
        records.push(row);
      }

      row = [];
      field = '';
    } else {
      field += char;
    }
  }

  if (quoted) {
    throw new Error('CSV contains an unclosed quoted field.');
  }

  if (field.length || row.length) {
    row.push(field.trim());

    if (row.some(value => value !== '')) {
      records.push(row);
    }
  }

  if (!records.length) return [];

  const headers = records
    .shift()
    .map(value => value.replace(/^\uFEFF/, '').trim());

  return records.map(values =>
    Object.fromEntries(
      headers.map((header, index) => [
        header,
        values[index] ?? ''
      ])
    )
  );
}

function cleanName(value) {
  return value.trim().replace(/\s+/g, ' ');
}

function findTeam(auction, name) {
  return auction.teams.find(
    team => team.name.toLowerCase() === name.trim().toLowerCase()
  );
}

function currentPlayer(auction) {
  return (
    auction.players.find(
      player => player.id === auction.currentPlayerId
    ) ?? null
  );
}

function playerSet(player) {
  return player.set ?? player.role ?? '';
}

function isHost(interaction) {
  return interaction.memberPermissions?.has(
    PermissionFlagsBits.Administrator
  );
}

function adminOnly(command) {
  return command.setDefaultMemberPermissions(
    PermissionFlagsBits.Administrator
  );
}

// ==========================================
// SLASH COMMANDS
// ==========================================
const commands = [
  // Create auction and choose number of teams
  adminOnly(
    new SlashCommandBuilder()
      .setName('auction-create')
      .setDescription('Create a new cricket auction')
      .addStringOption(option =>
        option
          .setName('name')
          .setDescription('Auction name')
          .setRequired(true)
      )
      .addNumberOption(option =>
        option
          .setName('purse')
          .setDescription('Initial purse per team in crore')
          .setRequired(true)
          .setMinValue(0.01)
          .setMaxValue(10000)
      )
      .addIntegerOption(option =>
        option
          .setName('teams')
          .setDescription('Number of teams')
          .setRequired(true)
          .setMinValue(2)
          .setMaxValue(20)
      )
  ),

  // Add a team manually
  adminOnly(
    new SlashCommandBuilder()
      .setName('team-add')
      .setDescription('Add a team manually')
      .addStringOption(option =>
        option
          .setName('name')
          .setDescription('Team name')
          .setRequired(true)
      )
  ),

  // Add a player manually
  adminOnly(
    new SlashCommandBuilder()
      .setName('player-add')
      .setDescription('Add a player to the auction')
      .addStringOption(option =>
        option
          .setName('name')
          .setDescription('Player name')
          .setRequired(true)
      )
      .addStringOption(option =>
        option
          .setName('role')
          .setDescription('Player set or category (e.g. Batter, Bowler)')
          .setRequired(true)
      )
      .addNumberOption(option =>
        option
          .setName('base-price')
          .setDescription('Base price in crore')
          .setRequired(true)
          .setMinValue(0)
          .setMaxValue(10000)
      )
  ),

  // Import players from CSV
  adminOnly(
    new SlashCommandBuilder()
      .setName('player-import')
      .setDescription('Import players from a CSV file')
      .addAttachmentOption(option =>
        option
          .setName('file')
          .setDescription('CSV with Player Name, Set, Base Price columns')
          .setRequired(true)
      )
  ),

  // Start auction
  adminOnly(
    new SlashCommandBuilder()
      .setName('auction-start')
      .setDescription('Start the auction')
  ),

  // Call next player
  adminOnly(
    new SlashCommandBuilder()
      .setName('next-player')
      .setDescription('Call the next player')
  ),

  // Mark player sold
  adminOnly(
    new SlashCommandBuilder()
      .setName('sold')
      .setDescription('Mark the current player as sold')
      .addStringOption(option =>
        option
          .setName('team')
          .setDescription('Team buying the player')
          .setRequired(true)
      )
      .addNumberOption(option =>
        option
          .setName('price')
          .setDescription('Final price in crore')
          .setRequired(true)
          .setMinValue(0)
          .setMaxValue(10000)
      )
  ),

  // Mark player unsold
  adminOnly(
    new SlashCommandBuilder()
      .setName('unsold')
      .setDescription('Mark the current player unsold')
  ),

  // View team purses
  new SlashCommandBuilder()
    .setName('purse')
    .setDescription('View team purses'),

  // View team squad
  new SlashCommandBuilder()
    .setName('squad')
    .setDescription('View a team squad')
    .addStringOption(option =>
      option
        .setName('team')
        .setDescription('Team name')
        .setRequired(true)
    ),

  // Auction summary
  new SlashCommandBuilder()
    .setName('auction-summary')
    .setDescription('View auction summary'),

  // End auction
  adminOnly(
    new SlashCommandBuilder()
      .setName('auction-end')
      .setDescription('End the auction')
  )
].map(command => command.toJSON());

// ==========================================
// DISCORD CLIENT
// ==========================================
const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

client.once('ready', () => {
  console.log(`Logged in successfully as ${client.user.tag}.`);
});

const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

// Tracks which administrator is entering team names.
const pendingTeamSetup = new Map();

function setupKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

// ==========================================
// TEAM SETUP BUTTONS
// ==========================================
function createTeamSetupButton() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('teamsetup_begin')
      .setLabel('Enter Team Names')
      .setEmoji('🏏')
      .setStyle(ButtonStyle.Primary)
  );
}

function createNextTeamButton(teamNumber) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('teamsetup_next')
      .setLabel(`Enter Team ${teamNumber}`)
      .setEmoji('➡️')
      .setStyle(ButtonStyle.Primary)
  );
}

// ==========================================
// TEAM NAME MODAL
// ==========================================
function createTeamModal(
  guildId,
  userId,
  teamNumber,
  totalTeams
) {
  const modal = new ModalBuilder()
    .setCustomId(
      `teamsetup_modal:${guildId}:${userId}:${teamNumber}:${totalTeams}`
    )
    .setTitle(`Enter Team ${teamNumber} of ${totalTeams}`);

  const input = new TextInputBuilder()
    .setCustomId('team_name')
    .setLabel(`Team ${teamNumber} name`)
    .setPlaceholder('e.g. Mumbai Indians')
    .setStyle(TextInputStyle.Short)
    .setMinLength(2)
    .setMaxLength(60)
    .setRequired(true);

  modal.addComponents(
    new ActionRowBuilder().addComponents(input)
  );

  return modal;
}

// ==========================================
// INTERACTION HANDLER
// ==========================================
client.on('interactionCreate', async interaction => {
  try {
    if (!interaction.guildId) {
      if (interaction.isRepliable()) {
        await interaction.reply({
          content: 'This bot can only manage auctions inside a Discord server.',
          ephemeral: interaction.inGuild()
        });
      }
      return;
    }

    if (
      interaction.isButton() &&
      interaction.customId === 'teamsetup_begin'
    ) {
      if (!isHost(interaction)) {
        return interaction.reply({
          content: 'Only server administrators can set up teams.',
          ephemeral: true
        });
      }

      const auction = stateFor(interaction.guildId);
      const setup = pendingTeamSetup.get(
        setupKey(interaction.guildId, interaction.user.id)
      );

      if (!setup) {
        return interaction.reply({
          content: 'No pending team setup. Run /auction-create first.',
          ephemeral: true
        });
      }

      if (auction.teams.length > 0) {
        return interaction.reply({
          content: 'Teams have already been added.',
          ephemeral: true
        });
      }

      await interaction.showModal(
        createTeamModal(
          interaction.guildId,
          interaction.user.id,
          1,
          setup.totalTeams
        )
      );

      return;
    }

    // --------------------------------------
    // BUTTON: ENTER NEXT TEAM
    // --------------------------------------
    if (
      interaction.isButton() &&
      interaction.customId === 'teamsetup_next'
    ) {
      if (!isHost(interaction)) {
        return interaction.reply({
          content: 'Only administrators can enter team names.',
          ephemeral: true
        });
      }

      const key = setupKey(
        interaction.guildId,
        interaction.user.id
      );

      const setup = pendingTeamSetup.get(key);
      const auction = stateFor(interaction.guildId);

      if (!setup) {
        return interaction.reply({
          content: 'Team setup expired. Run /auction-create again.',
          ephemeral: true
        });
      }

      if (auction.teams.length >= setup.totalTeams) {
        return interaction.reply({
          content: 'All requested teams have already been added.',
          ephemeral: true
        });
      }

      await interaction.showModal(
        createTeamModal(
          interaction.guildId,
          interaction.user.id,
          auction.teams.length + 1,
          setup.totalTeams
        )
      );

      return;
    }

    // --------------------------------------
    // MODAL: SAVE TEAM NAME
    // --------------------------------------
    if (
      interaction.isModalSubmit() &&
      interaction.customId.startsWith('teamsetup_modal:')
    ) {
      const parts = interaction.customId.split(':');
      const guildId = parts[1];
      const userId = parts[2];
      const teamNumber = Number(parts[3]);
      const totalTeams = Number(parts[4]);

      if (
        parts.length !== 5 ||
        interaction.guildId !== guildId ||
        interaction.user.id !== userId
      ) {
        return interaction.reply({
          content: 'This team form belongs to another administrator.',
          ephemeral: true
        });
      }

      if (!isHost(interaction)) {
        return interaction.reply({
          content: 'Only administrators can add teams.',
          ephemeral: true
        });
      }

      const key = setupKey(guildId, userId);
      const setup = pendingTeamSetup.get(key);
      const auction = stateFor(guildId);

      if (!setup || setup.totalTeams !== totalTeams) {
        return interaction.reply({
          content: 'Team setup expired. Run /auction-create again.',
          ephemeral: true
        });
      }

      if (auction.teams.length >= totalTeams) {
        return interaction.reply({
          content: 'All requested teams have already been added.',
          ephemeral: true
        });
      }

      if (
        !Number.isInteger(teamNumber) ||
        teamNumber !== auction.teams.length + 1
      ) {
        return interaction.reply({
          content: 'This team form is no longer current. Click the team button again.',
          ephemeral: true
        });
      }

      const name = cleanName(
        interaction.fields.getTextInputValue('team_name')
      );

      if (name.length < 2 || name.length > 60) {
        return interaction.reply({
          content: 'Team names must be between 2 and 60 characters.',
          components: [
            createNextTeamButton(auction.teams.length + 1)
          ],
          ephemeral: true
        });
      }

      if (findTeam(auction, name)) {
        return interaction.reply({
          content: `The team **${name}** already exists. Click below to try again.`,
          components: [
            createNextTeamButton(auction.teams.length + 1)
          ],
          ephemeral: true
        });
      }

      auction.teams.push({
        name,
        initialPurse: auction.initialPurse,
        spent: 0,
        squad: []
      });

      saveDb();

      const addedCount = auction.teams.length;

      if (addedCount < totalTeams) {
        return interaction.reply({
          content:
            `✅ Added **${name}**!\n` +
            `📊 Progress: **${addedCount}/${totalTeams} teams**\n\n` +
            `Click below to enter the next team.`,
          components: [
            createNextTeamButton(addedCount + 1)
          ],
          ephemeral: true
        });
      }

      pendingTeamSetup.delete(key);

      const teamList = auction.teams
        .map(
          (team, index) =>
            `**${index + 1}.** ${team.name} — ${money(team.initialPurse)}`
        )
        .join('\n');

      return interaction.reply({
        content:
          `🎉 **All ${totalTeams} teams added successfully!**\n\n` +
          `${teamList}\n\n` +
          `Next, import players using \`/player-import\`, or add them using \`/player-add\`.`,
        ephemeral: true
      });
    }

    // Ignore other component interactions.
    if (!interaction.isChatInputCommand()) return;

    // --------------------------------------
    // ADMIN PERMISSION CHECK
    // --------------------------------------
    const adminCommands = new Set([
      'auction-create',
      'team-add',
      'player-add',
      'player-import',
      'auction-start',
      'next-player',
      'sold',
      'unsold',
      'auction-end'
    ]);

    if (
      adminCommands.has(interaction.commandName) &&
      !isHost(interaction)
    ) {
      return interaction.reply({
        content: 'Only server administrators can use this command.',
        ephemeral: true
      });
    }

    const auction = stateFor(interaction.guildId);
    const command = interaction.commandName;

    // ======================================
    // CREATE AUCTION
    // ======================================
    if (command === 'auction-create') {
      const name = cleanName(
        interaction.options.getString('name', true)
      );

      if (name.length < 2 || name.length > 100) {
        return interaction.reply({
          content: 'Auction names must be between 2 and 100 characters.',
          ephemeral: true
        });
      }

      const purse = interaction.options.getNumber('purse', true);

      const totalTeams = interaction.options.getInteger(
        'teams',
        true
      );

      db[interaction.guildId] = {
        auctionName: name,
        initialPurse: purse,
        expectedTeams: totalTeams,
        started: false,
        ended: false,
        teams: [],
        players: [],
        currentPlayerId: null
      };

      pendingTeamSetup.set(
        setupKey(interaction.guildId, interaction.user.id),
        { totalTeams }
      );

      saveDb();

      return interaction.reply({
        content:
          `🏏 **${name}** created successfully!\n\n` +
          `💰 Initial purse per team: **${money(purse)}**\n` +
          `👥 Number of teams: **${totalTeams}**\n\n` +
          `Click the button below to enter team names one by one.`,
        components: [createTeamSetupButton()]
      });
    }

    // ======================================
    // ADD TEAM MANUALLY
    // ======================================
    if (command === 'team-add') {
      if (auction.started) {
        return interaction.reply({
          content: 'Teams cannot be added after the auction starts.',
          ephemeral: true
        });
      }

      if (
        auction.expectedTeams > 0 &&
        auction.teams.length >= auction.expectedTeams
      ) {
        return interaction.reply({
          content: 'You have already added all the requested teams.',
          ephemeral: true
        });
      }

      const name = cleanName(
        interaction.options.getString('name', true)
      );

      if (name.length < 2 || name.length > 60) {
        return interaction.reply({
          content: 'Team names must be between 2 and 60 characters.',
          ephemeral: true
        });
      }

      if (findTeam(auction, name)) {
        return interaction.reply({
          content: 'A team with that name already exists.',
          ephemeral: true
        });
      }

      auction.teams.push({
        name,
        initialPurse: auction.initialPurse,
        spent: 0,
        squad: []
      });

      saveDb();

      return interaction.reply(
        `✅ Added team **${name}** with purse ${money(auction.initialPurse)}.`
      );
    }

    // ======================================
    // IMPORT PLAYERS FROM CSV
    // ======================================
    if (command === 'player-import') {
      if (auction.started) {
        return interaction.reply({
          content: 'Players can only be imported before the auction starts.',
          ephemeral: true
        });
      }

      const attachment = interaction.options.getAttachment('file', true);

      if (!attachment.name.toLowerCase().endsWith('.csv')) {
        return interaction.reply({
          content: 'Please upload a .csv file.',
          ephemeral: true
        });
      }

      if (attachment.size > 8 * 1024 * 1024) {
        return interaction.reply({
          content: 'The CSV file must be smaller than 8 MB.',
          ephemeral: true
        });
      }

      await interaction.deferReply({ ephemeral: true });

      const response = await fetch(attachment.url);

      if (!response.ok) {
        throw new Error(`CSV download failed: HTTP ${response.status}`);
      }

      const csvText = await response.text();
      const rows = parseCsv(csvText);

      if (!rows.length) {
        return interaction.editReply('The CSV file is empty.');
      }

      const normalizeHeader = value =>
        String(value ?? '')
          .trim()
          .toLowerCase()
          .replace(/\s+/g, ' ');

      const headers = Object.keys(rows[0]).reduce(
        (map, header) => {
          map[normalizeHeader(header)] = header;
          return map;
        },
        {}
      );

      const nameKey =
        headers['player name'] ??
        headers['name'] ??
        headers['player'];

      const setKey = headers['set'];

      const priceKey =
        headers['base price'] ??
        headers['base price (cr)'] ??
        headers['base-price'];

      if (!nameKey || !setKey || !priceKey) {
        const missing = [];
        if (!nameKey) missing.push('Player Name');
        if (!setKey) missing.push('Set');
        if (!priceKey) missing.push('Base Price');
        return interaction.editReply(
          `Missing required CSV column(s): ${missing.join(', ')}. ` +
          'Expected format: Player Name,Set,Base Price.'
        );
      }

      const existingNames = new Set(
        auction.players.map(player =>
          player.name.toLowerCase()
        )
      );

      const seenInFile = new Set();
      const imported = [];
      const errors = [];

      rows.forEach((row, index) => {
        const rowNumber = index + 2;

        const name = cleanName(
          String(row[nameKey] ?? '')
        );

        const set = cleanName(
          String(row[setKey] ?? '')
        );

        const rawPrice = String(
          row[priceKey] ?? ''
        ).trim().replace(',', '.');

        if (!name && !set && !rawPrice) return;

        if (!name || !set || !rawPrice) {
          errors.push(
            `Row ${rowNumber}: missing player name, set, or base price.`
          );
          return;
        }

        const basePrice = Number(rawPrice);

        if (
          !Number.isFinite(basePrice) ||
          basePrice < 0 ||
          basePrice > 10000
        ) {
          errors.push(
            `Row ${rowNumber} (${name}): base price must be between 0 and 10000 crore.`
          );
          return;
        }

        const key = name.toLowerCase();

        if (existingNames.has(key) || seenInFile.has(key)) {
          errors.push(
            `Row ${rowNumber} (${name}): duplicate player; skipped.`
          );
          return;
        }

        seenInFile.add(key);

        imported.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${imported.length}`,
          name,
          set,
          basePrice,
          status: 'pending',
          soldTo: null,
          soldPrice: null
        });
      });

      if (imported.length === 0) {
        const errorText = errors.slice(0, 10).join('\n');

        return interaction.editReply(
          (
            `No players were imported.\n${errorText || 'Check that your CSV has valid player rows.'}`
          ).slice(0, 1900)
        );
      }

      auction.players.push(...imported);
      saveDb();

      const errorText = errors.length
        ? `\n\n**Rows skipped:** ${errors.length}\n` +
          errors.slice(0, 8).join('\n') +
          (errors.length > 8
            ? `\n…and ${errors.length - 8} more.`
            : '')
        : '';

      return interaction.editReply(
        `✅ Imported **${imported.length} players** from **${attachment.name}**.\n` +
        `📋 Total players in auction: **${auction.players.length}**.` +
        errorText
      );
    }
        // ======================================
    // ADD PLAYER
    // ======================================
    if (command === 'player-add') {
      if (auction.started) {
        return interaction.reply({
          content: 'Players can only be added before the auction starts.',
          ephemeral: true
        });
      }

      const name = cleanName(
        interaction.options.getString('name', true)
      );

      const set = cleanName(
        interaction.options.getString('role', true)
      );

      const basePrice = interaction.options.getNumber(
        'base-price',
        true
      );

      const duplicate = auction.players.some(
        player => player.name.toLowerCase() === name.toLowerCase()
      );

      if (duplicate) {
        return interaction.reply({
          content: 'A player with that name already exists.',
          ephemeral: true
        });
      }

      if (name.length < 1 || name.length > 100 || !set || set.length > 100) {
        return interaction.reply({
          content: 'Player names and sets must be between 1 and 100 characters.',
          ephemeral: true
        });
      }

      auction.players.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        set,
        basePrice,
        status: 'pending',
        soldTo: null,
        soldPrice: null
      });

      saveDb();

      return interaction.reply(
        `✅ Added **${name}** — ${set}\n` +
        `Base price: **${money(basePrice)}**\n` +
        `Queue position: **${auction.players.length}**`
      );
    }

    // ======================================
    // START AUCTION
    // ======================================
    if (command === 'auction-start') {
      if (auction.started && !auction.ended) {
        return interaction.reply({
          content: 'The auction has already started.',
          ephemeral: true
        });
      }

      if (
        auction.expectedTeams > 0 &&
        auction.teams.length !== auction.expectedTeams
      ) {
        return interaction.reply({
          content:
            `You selected ${auction.expectedTeams} teams, ` +
            `but only ${auction.teams.length} have been added.`,
          ephemeral: true
        });
      }

      if (auction.teams.length < 2) {
        return interaction.reply({
          content: 'Add at least two teams first.',
          ephemeral: true
        });
      }

      if (auction.players.length === 0) {
        return interaction.reply({
          content: 'Add at least one player first.',
          ephemeral: true
        });
      }

      auction.started = true;
      auction.ended = false;

      saveDb();

      return interaction.reply(
        `🏏 **${auction.auctionName} is ready!**\n` +
        `Teams: **${auction.teams.length}**\n` +
        `Players: **${auction.players.length}**\n\n` +
        `Use \`/next-player\` to call the first player.`
      );
    }

    // ======================================
    // NEXT PLAYER
    // ======================================
    if (command === 'next-player') {
      if (!auction.started || auction.ended) {
        return interaction.reply({
          content: 'Start an auction first, or the auction has ended.',
          ephemeral: true
        });
      }

      if (auction.currentPlayerId) {
        return interaction.reply({
          content:
            'Resolve the current player with `/sold` or `/unsold` first.',
          ephemeral: true
        });
      }

      const player = auction.players.find(
        item => item.status === 'pending'
      );

      if (!player) {
        return interaction.reply(
          '🏁 All players have been processed. Use `/auction-summary` to review results.'
        );
      }

      auction.currentPlayerId = player.id;

      saveDb();

      const embed = new EmbedBuilder()
        .setTitle(`🏏 ${auction.auctionName}`)
        .setDescription(
          `## ${player.name}\n` +
          `**Set:** ${playerSet(player)}\n` +
          `**Base Price:** ${money(player.basePrice)}\n\n` +
          `🔨 **UP FOR AUCTION**`
        )
        .setFooter({
          text:
            `Player ${auction.players.indexOf(player) + 1} ` +
            `of ${auction.players.length}`
        });

      return interaction.reply({ embeds: [embed] });
    }

    // ======================================
    // SOLD
    // ======================================
    if (command === 'sold') {
      if (!auction.started || auction.ended) {
        return interaction.reply({
          content: 'There is no active auction.',
          ephemeral: true
        });
      }

      const player = currentPlayer(auction);

      if (!player) {
        return interaction.reply({
          content: 'Call a player first using `/next-player`.',
          ephemeral: true
        });
      }

      const teamName = interaction.options.getString('team', true);
      const price = interaction.options.getNumber('price', true);
      const team = findTeam(auction, teamName);

      if (!team) {
        return interaction.reply({
          content: `Team **${teamName}** was not found.`,
          ephemeral: true
        });
      }

      if (price < player.basePrice) {
        return interaction.reply({
          content:
            `The price cannot be below the base price of ${money(player.basePrice)}.`,
          ephemeral: true
        });
      }

      const remaining = team.initialPurse - team.spent;

      if (price > remaining + 1e-9) {
        return interaction.reply({
          content: `${team.name} has only ${money(remaining)} remaining.`,
          ephemeral: true
        });
      }

      team.spent = Number((team.spent + price).toFixed(2));

      team.squad.push({
        playerId: player.id,
        name: player.name,
        set: playerSet(player),
        price
      });

      player.status = 'sold';
      player.soldTo = team.name;
      player.soldPrice = price;
      auction.currentPlayerId = null;

      saveDb();

      const remainingAfter = team.initialPurse - team.spent;

      const embed = new EmbedBuilder()
        .setTitle('🔨 PLAYER SOLD!')
        .setDescription(
          `**${player.name}** → **${team.name}**\n` +
          `Selling price: **${money(price)}**`
        )
        .addFields(
          {
            name: 'Remaining Purse',
            value: money(remainingAfter),
            inline: true
          },
          {
            name: 'Players in Squad',
            value: String(team.squad.length),
            inline: true
          },
          {
            name: 'Total Spent',
            value: money(team.spent),
            inline: true
          },
          {
            name: 'Squad',
            value: team.squad
              .map(player => `${player.name} (${money(player.price)})`)
              .join('\n')
              .slice(0, 1024)
          }
        );

      return interaction.reply({ embeds: [embed] });
    }

    // ======================================
    // UNSOLD
    // ======================================
    if (command === 'unsold') {
      const player = currentPlayer(auction);

      if (!auction.started || auction.ended || !player) {
        return interaction.reply({
          content: 'Call a player first using `/next-player`.',
          ephemeral: true
        });
      }

      player.status = 'unsold';
      auction.currentPlayerId = null;

      saveDb();

      return interaction.reply(
        `❌ **${player.name}** is **UNSOLD**.\n` +
        `Use \`/next-player\` to continue.`
      );
    }

    // ======================================
    // TEAM PURSES
    // ======================================
    if (command === 'purse') {
      if (auction.teams.length === 0) {
        return interaction.reply(
          'No teams yet. An administrator can create an auction using `/auction-create`.'
        );
      }

      const lines = auction.teams.map(team =>
        `**${team.name}**\n` +
        `Remaining: ${money(team.initialPurse - team.spent)} · ` +
        `Spent: ${money(team.spent)} · ` +
        `Players: ${team.squad.length}`
      );

      const embed = new EmbedBuilder()
        .setTitle(`💰 ${auction.auctionName} — Team Purses`)
        .setDescription(lines.join('\n\n').slice(0, 4000));

      return interaction.reply({ embeds: [embed] });
    }

    // ======================================
    // TEAM SQUAD
    // ======================================
    if (command === 'squad') {
      const teamName = interaction.options.getString('team', true);
      const team = findTeam(auction, teamName);

      if (!team) {
        return interaction.reply({
          content: `Team **${teamName}** was not found.`,
          ephemeral: true
        });
      }

      const roster = team.squad.length
        ? team.squad
            .map(
              (player, index) =>
                `${index + 1}. **${player.name}** — ` +
                `${playerSet(player)} — ${money(player.price)}`
            )
            .join('\n')
        : 'No players purchased yet.';

      const embed = new EmbedBuilder()
        .setTitle(`🏆 ${team.name} Squad`)
        .setDescription(roster.slice(0, 4000))
        .addFields(
          {
            name: 'Remaining Purse',
            value: money(team.initialPurse - team.spent),
            inline: true
          },
          {
            name: 'Total Spent',
            value: money(team.spent),
            inline: true
          },
          {
            name: 'Players',
            value: String(team.squad.length),
            inline: true
          }
        );

      return interaction.reply({ embeds: [embed] });
    }
        // ======================================
    // AUCTION SUMMARY
    // ======================================
    if (command === 'auction-summary') {
      const sold = auction.players.filter(
        player => player.status === 'sold'
      ).length;

      const unsold = auction.players.filter(
        player => player.status === 'unsold'
      ).length;

      const pending = auction.players.filter(
        player => player.status === 'pending'
      ).length;

      const teamLines = auction.teams.map(team =>
        `**${team.name}** — ${team.squad.length} players · ` +
        `Spent ${money(team.spent)} · ` +
        `Remaining ${money(team.initialPurse - team.spent)}`
      );

      const embed = new EmbedBuilder()
        .setTitle(`📊 ${auction.auctionName} — Summary`)
        .setDescription(
          teamLines.join('\n').slice(0, 3500) || 'No teams added yet.'
        )
        .addFields(
          {
            name: 'Sold',
            value: String(sold),
            inline: true
          },
          {
            name: 'Unsold',
            value: String(unsold),
            inline: true
          },
          {
            name: 'Pending',
            value: String(pending),
            inline: true
          }
        );

      return interaction.reply({ embeds: [embed] });
    }

    // ======================================
    // END AUCTION
    // ======================================
    if (command === 'auction-end') {
      if (!auction.started || auction.ended) {
        return interaction.reply({
          content: 'There is no active auction to end.',
          ephemeral: true
        });
      }

      auction.ended = true;
      auction.currentPlayerId = null;

      saveDb();

      return interaction.reply(
        `🏁 **${auction.auctionName} has ended.**\n` +
        `Use \`/auction-summary\` to see the final results.`
      );
    }
  } catch (error) {
    console.error('Interaction error:', error);

    const message =
      'Something went wrong. Check the terminal for details.';

    if (interaction.replied || interaction.deferred) {
      try {
        await interaction.followUp({
          content: message,
          ephemeral: true
        });
      } catch (responseError) {
        console.error('Failed to send interaction error response:', responseError);
      }
    } else {
      try {
        await interaction.reply({
          content: message,
          ephemeral: true
        });
      } catch (responseError) {
        console.error('Failed to send interaction error response:', responseError);
      }
    }
  }
});

// ==========================================
// START BOT
// ==========================================
async function startBot() {
  try {
    await rest.put(
      Routes.applicationCommands(CLIENT_ID),
      { body: commands }
    );
    console.log('Global slash commands registered successfully.');
  } catch (error) {
    console.error(
      'Global slash command registration failed:',
      error?.name ?? 'Unknown error',
      error?.code ?? ''
    );
  }

  try {
    await client.login(DISCORD_TOKEN);
  } catch (error) {
    console.error(
      'Bot login failed. Check DISCORD_TOKEN and the application bot configuration.',
      error?.name ?? 'Unknown error',
      error?.code ?? ''
    );
    process.exitCode = 1;
  }
}

startBot();